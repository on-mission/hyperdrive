import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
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
      for (let repeat = 0; repeat < 2; repeat++)
        expect(
          await readRecent(
            host,
            host.historySnapshot(sessionId),
            size,
            { after: 'm1' },
            undefined,
            undefined,
            message => {
              throw Error(message)
            },
            2
          )
        ).toEqual(expected)
    }
    if (tail) {
      const section = host.withRecent(sessionId, current =>
        current.recentSection(Number.MAX_SAFE_INTEGER, 'before')
      )
      const tailRow = host
        .readHistory({ sessionId, raw: false })
        .entries.find(
          row =>
            row.type === 'change' &&
            (row.change as { id?: string }).id === 'tail'
        )
      expect(section).toBeDefined()
      expect(
        (section?.position ?? 0) >= (tailRow?.cursor.entry ?? Infinity)
      ).toBe(inside)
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

test('a fresh fork does not read or save sections before its seed is final', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-recent-fork-'))
  const directory = join(root, 'sessions', sessionId)
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    store.setInitialFork({ vendorSessionId: 'parent' }, { kind: 'latest' })
    store.appendHistory(
      'fixture',
      Array.from({ length: 4 }, (_, i) =>
        makeEntry(
          sessionId,
          { type: 'message.user', text: `m${i}`, steer: false },
          `m${i}`,
          i
        )
      ) as JsonValue[]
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
    expect(
      await readRecent(
        host,
        host.historySnapshot(sessionId),
        1,
        {},
        undefined,
        undefined,
        () => {},
        2
      )
    ).toBeUndefined()
    expect(
      host.withRecent(sessionId, current =>
        current.recentSection(Number.MAX_SAFE_INTEGER, 'before')
      )
    ).toBeUndefined()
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
        undefined,
        () => {},
        2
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
      undefined,
      () => {},
      2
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

test.skipIf(process.env['HYPER_OLD_HYPER_DIST'] === undefined)(
  'old and new store readers alternate without losing sections or new messages',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'hyper-recent-old-'))
    const directory = join(root, 'sessions', sessionId)
    const old = (await import(
      pathToFileURL(
        join(process.env['HYPER_OLD_HYPER_DIST']!, 'host/session-store.js')
      ).href
    )) as typeof import('../../host/session-store.js')
    const store = DurableSessionStore.create(
      directory,
      fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
    )
    const messages = (start: number, end: number) =>
      Array.from({ length: end - start }, (_, i) =>
        makeEntry(
          sessionId,
          { type: 'message.user', text: `m${i + start}`, steer: false },
          `m${i + start}`,
          i + start
        )
      ) as JsonValue[]
    try {
      store.appendHistory('initial', messages(0, 4))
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
        (
          await readRecent(
            host,
            host.historySnapshot(sessionId),
            2,
            {},
            undefined,
            undefined,
            () => {},
            2
          )
        )?.entries.map(entry => entry.id)
      ).toEqual(['m2', 'm3'])
      const prior = old.DurableSessionStore.open(directory)
      try {
        expect(prior.history(false)).toHaveLength(4)
        prior.appendHistory('old-append', messages(4, 6))
      } finally {
        prior.close()
      }
      expect(
        (
          await readRecent(
            host,
            host.historySnapshot(sessionId),
            2,
            {},
            undefined,
            undefined,
            () => {},
            2
          )
        )?.entries.map(entry => entry.id)
      ).toEqual(['m4', 'm5'])
      const again = old.DurableSessionStore.open(directory)
      try {
        expect(again.history(false)).toHaveLength(6)
      } finally {
        again.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test('a session with few messages and long turns gets a section every few rows, and pages read the same', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-recent-rows-'))
  const directory = join(root, 'sessions', sessionId)
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  // Eight messages, each followed by twelve rows without one.
  const entries = Array.from({ length: 8 }, (_, m) => [
    makeEntry(
      sessionId,
      { type: 'message.user', text: `m${m}`, steer: false },
      `m${m}`,
      1
    ),
    ...Array.from({ length: 12 }, (_, n) =>
      makeEntry(sessionId, { type: 'notice', message: 'x' }, `n${m}-${n}`, 1)
    )
  ]).flat()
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
  const sections = () =>
    host.withRecent(sessionId, current => {
      const found: number[] = []
      for (
        let section = current.recentSection(Number.MAX_SAFE_INTEGER, 'before');
        section !== undefined;
        section = current.recentSection(section.count, 'before')
      )
        found.unshift(section.count)
      return found
    })
  const read = (direction: { before?: string }, sectionRows: number) =>
    readRecent(
      host,
      host.historySnapshot(sessionId),
      2,
      direction,
      undefined,
      undefined,
      message => {
        throw Error(message)
      },
      4,
      sectionRows
    )
  try {
    const full = sharedEntries(
      sessionId,
      host.readHistory({ sessionId, raw: false }),
      false
    )
    const pages = async () => {
      for (const before of [undefined, 'm7', 'm5', 'm3', 'm1'])
        expect(
          await read(before === undefined ? {} : { before }, 16),
          `before ${before}`
        ).toEqual(recentPart(full, 2, before === undefined ? {} : { before }))
    }
    // An older reader cut a section every four messages only.
    expect(await read({}, Number.MAX_SAFE_INTEGER)).toEqual(
      recentPart(full, 2, {})
    )
    expect(sections()).toEqual([4, 8])
    // Reading older pages adds the sections that span lacked.
    await pages()
    expect(sections()).toEqual([2, 3, 4, 5, 6, 7, 8])
    await pages()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
