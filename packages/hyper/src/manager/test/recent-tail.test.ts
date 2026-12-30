import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import {
  createSharedProjection,
  makeEntry,
  sharedEntries
} from '../../events/projection.js'
import { recentPart } from '../../events/recent.js'
import type { JsonValue } from '../../events/values.js'
import { createKeeperHost } from '../../host/host.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createMessageTail } from '../message-tail.js'
import { readRecent } from '../recent.js'

test.each([
  { tail: false, inside: false },
  { tail: false, inside: true },
  { tail: true, inside: false },
  { tail: true, inside: true }
])('after includes the correct tail (tail: $tail, inside: $inside)', async ({
  tail,
  inside
}) => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-recent-tail-'))
  const directory = join(root, 'sessions', sessionId)
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const store = DurableSessionStore.create(directory, definition)
  const message = (id: string) =>
    makeEntry(
      sessionId,
      { type: 'message.user', text: id, steer: false },
      id,
      1
    )
  const notice = (id: string) =>
    makeEntry(sessionId, { type: 'notice', message: id }, id, 1)
  const entries = [
    message('m1'),
    message('m2'),
    message('m3'),
    ...(inside ? [notice('padding')] : []),
    message('m4'),
    ...(tail ? [notice('tail')] : [])
  ]
  try {
    store.appendHistory(
      'fixture',
      JSON.parse(JSON.stringify(entries)) as JsonValue[]
    )
  } finally {
    store.close()
  }
  const host = createKeeperHost({
    directory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    nodeBinary: process.execPath,
    providers: []
  })
  try {
    const full = sharedEntries(
      sessionId,
      host.readHistory({ sessionId, raw: false }),
      false
    )
    const anchor = full.findIndex(entry => entry.id === 'm1')
    const messages = full.flatMap((entry, index) =>
      entry.type === 'message.user' ? [index] : []
    )
    for (const size of [2, 3, 4]) {
      const remaining = messages.filter(index => index > anchor)
      const end =
        remaining.length >= size ? remaining[size - 1]! + 1 : full.length
      const expected = {
        entries: full.slice(anchor + 1, end),
        older: true,
        newer: end < full.length
      }
      expect(
        await readRecent(
          host,
          host.historySnapshot(sessionId),
          size,
          { after: 'm1' },
          undefined,
          undefined
        )
      ).toEqual(expected)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the last message keeps the synthetic completion from an earlier compaction start', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-recent-old-compaction-'))
  const store = DurableSessionStore.create(
    join(root, 'sessions', sessionId),
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    const change = (id: string, entry: object) =>
      makeEntry(sessionId, entry, id, 1) as JsonValue
    store.appendHistory('fixture', [
      change('early-compaction', {
        type: 'compaction.started',
        turnId: null,
        attemptId: 'old-attempt'
      }),
      ...Array.from({ length: 256 }, (_, index) =>
        change(`m${index}`, {
          type: 'message.user',
          text: 'message',
          steer: false
        })
      ),
      change('end', {
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'completed'
      })
    ])
  } finally {
    store.close()
  }
  const host = createKeeperHost({
    directory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    nodeBinary: process.execPath,
    providers: []
  })
  try {
    const view = host.historySnapshot(sessionId)
    const project = createSharedProjection(sessionId)
    const full = [...host.historyPages(view, { raw: false })].flatMap(entries =>
      project({ ...view, entries }, false)
    )
    const expected = recentPart(full, 1, {})
    expect(expected?.entries).toContainEqual(
      expect.objectContaining({
        type: 'compaction.finished',
        attemptId: 'old-attempt',
        outcome: 'interrupted'
      })
    )
    const reader = createMessageTail(
      host,
      undefined,
      undefined,
      () => {},
      () => {}
    )
    for (let pass = 0; pass < 2; pass++) {
      const part = await reader.read(view, 1, {})
      if (part == null) throw Error('Missing indexed window')
      const { entries, through, ...bounds } = part
      expect({
        ...bounds,
        entries: entries.map(({ seq: _, ...entry }) => entry)
      }).toEqual(expected)
      expect(Number.isSafeInteger(through)).toBe(true)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('damage in a row read for a part falls back to the full feed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-recent-damaged-'))
  const directory = join(root, 'sessions', sessionId)
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    const events = [
      makeEntry(
        sessionId,
        { type: 'turn.started', turnId: 'turn' },
        'start',
        1
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        makeEntry(
          sessionId,
          { type: 'message.user', text: `m${i}`, steer: false },
          `m${i}`,
          i + 2
        )
      ),
      makeEntry(
        sessionId,
        { type: 'turn.completed', turnId: 'turn', outcome: 'completed' },
        'end',
        9
      )
    ]
    store.appendHistory('fixture', events as JsonValue[])
  } finally {
    store.close()
  }
  const host = createKeeperHost({
    directory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    nodeBinary: process.execPath,
    providers: []
  })
  try {
    expect(
      await readRecent(
        host,
        host.historySnapshot(sessionId),
        1,
        {},
        undefined,
        undefined
      )
    ).toBeDefined()
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec("UPDATE history SET value = X'00' WHERE position = 8")
    } finally {
      db.close()
    }
    const full = sharedEntries(
      sessionId,
      host.readHistory({ sessionId, raw: true }),
      true
    ).filter(entry => entry.type !== 'raw' || entry.issue !== undefined)
    const expected = recentPart(full, 1, {})
    const cached = await readRecent(
      host,
      host.historySnapshot(sessionId),
      1,
      {},
      undefined,
      undefined
    )
    expect(cached).toBeUndefined()
    expect(
      expected?.entries.some(
        entry => entry.type === 'raw' && entry.issue !== undefined
      )
    ).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
