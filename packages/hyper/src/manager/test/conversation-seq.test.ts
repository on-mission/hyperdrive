import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test } from 'vitest'
import { connectSessionManager } from '../../endpoint/client.js'
import { serveSessionManager } from '../../endpoint/server.js'
import { makeEntry } from '../../events/projection.js'
import type { SharedEntry } from '../../events/schema.js'
import {
  entrySequence,
  rowEndSequence,
  sequenceStride
} from '../../events/sequence.js'
import type { SubscriberDrop } from '../../events/session-types.js'
import type { JsonValue } from '../../events/values.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import type { SessionManager } from '../types.js'

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-seq-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'sessions', sessionId)
  const store = DurableSessionStore.create(
    path,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    const change = (id: string, fields: object) =>
      makeEntry(sessionId, fields, id, 1) as unknown as JsonValue
    store.appendHistory('entries', [
      change('first', { type: 'message.user', text: 'first', steer: false }),
      change('notice', { type: 'notice', message: 'between messages' }),
      change('second', { type: 'message.user', text: 'second', steer: false }),
      change('third', { type: 'message.user', text: 'third', steer: false })
    ])
  } finally {
    store.close()
  }
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  return { root, manager, path }
}

const read = async (
  manager: Pick<SessionManager, 'read'>,
  input: Omit<Parameters<SessionManager['read']>[0], 'sessionId'> = {}
) => {
  const entries: SharedEntry[] = []
  const result = await manager.read({ sessionId, ...input }, entry => {
    entries.push(entry)
  })
  return { ...result, entries }
}

test('sequence suffixes share canonical positions and indexed reads omit sequence metadata', async () => {
  const { manager } = await fixture()
  const full = await read(manager, { raw: true })
  const epoch = full.epoch
  if (epoch === undefined || full.through === undefined)
    throw Error('No sequence metadata')
  expect(full.entries.map(entry => entry.seq)).toEqual(
    [1, 2, 3, 4].map(row => row * sequenceStride)
  )
  expect(full.through).toBe(5 * sequenceStride - 1)
  for (const seq of [
    0,
    ...full.entries.map(entry => entry.seq ?? 0),
    full.through
  ]) {
    const suffix = await read(manager, { after: { epoch, seq } })
    expect(suffix.entries).toEqual(
      full.entries.filter(entry => (entry.seq ?? 0) > seq)
    )
    expect(suffix.through).toBe(full.through)
  }
  const typed = await read(manager, { types: ['notice'] })
  expect(typed.entries).toEqual(
    full.entries
      .filter(entry => entry.type === 'notice')
      .map(({ seq: _, ...entry }) => entry)
  )
  const before = await read(manager, { before: 'third', messages: 1 })
  expect(before.entries).toEqual(
    full.entries.slice(1, 3).map(({ seq: _, ...entry }) => entry)
  )
  expect(before.through).toBeUndefined()
  expect(typed.epoch).toBeUndefined()
  const page = await read(manager, { after: { epoch, seq: 0 }, messages: 1 })
  expect(page.entries).toEqual(full.entries.slice(0, 1))
  expect(page.through).toBe(rowEndSequence(1))
  expect(
    await read(manager, { after: { epoch, seq: full.through + 1 } })
  ).toMatchObject({
    epoch,
    through: full.through,
    reset: true,
    entries: []
  })
})

test('served reads and subscriptions preserve sequence positions and reset', async () => {
  const { root, manager } = await fixture()
  const server = await serveSessionManager(manager)
  try {
    const client = await connectSessionManager({ dataDirectory: root })
    const local = await read(manager)
    const remote = await read(client)
    expect(remote).toEqual(local)
    if (local.epoch === undefined || local.through === undefined)
      throw Error('No sequence metadata')
    const after = { epoch: local.epoch, seq: local.entries[0]?.seq ?? 0 }
    const observed: SharedEntry[] = []
    const stop = await client.subscribe({ sessionId, after }, entry => {
      observed.push(entry)
    })
    try {
      expect(stop.epoch).toBe(local.epoch)
      expect(stop.through).toBe(local.through)
      await expect.poll(() => observed).toEqual(local.entries.slice(1))
    } finally {
      stop()
    }
    const stale = { epoch: 'stale', seq: 0 }
    expect(await read(client, { after: stale })).toMatchObject({
      reset: true,
      entries: []
    })
    const reset = await client.subscribe({ sessionId, after: stale }, () => {
      throw Error('A reset must not deliver an entry')
    })
    expect(reset.reset).toBe(true)
    expect(reset.epoch).toBe(local.epoch)
    expect(reset.through).toBe(local.through)
    reset()
  } finally {
    await server.close()
  }
})

test('a subscription stops before the next delivery when its generation changes', async () => {
  const { manager, path } = await fixture()
  const full = await read(manager)
  const epoch = full.epoch
  if (epoch === undefined) throw Error('No conversation epoch')
  expect(await manager.getSession({ sessionId })).toMatchObject({
    epoch,
    lastSeq: full.entries.at(-1)?.seq
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const dropped = Promise.withResolvers<SubscriberDrop>()
  const received: SharedEntry[] = []
  const stop = await manager.subscribe(
    { sessionId, after: { epoch, seq: 0 }, onDrop: dropped.resolve },
    async entry => {
      received.push(entry)
      entered.resolve()
      await release.promise
    }
  )
  try {
    await entered.promise
    const db = new DatabaseSync(join(path, 'session.sqlite'))
    try {
      db.exec('UPDATE history SET value = value WHERE position = 1')
    } finally {
      db.close()
    }
    release.resolve()
    expect(await dropped.promise).toMatchObject({
      reason: 'epoch-changed',
      lastCursor: { epoch, seq: full.entries[0]?.seq },
      lastEventId: full.entries[0]?.id
    })
    expect(received).toEqual(full.entries.slice(0, 1))
    const reset = await read(manager, {
      after: { epoch, seq: full.entries[0]?.seq ?? 0 }
    })
    expect(reset).toMatchObject({ reset: true, entries: [] })
    expect(reset.epoch).not.toBe(epoch)
  } finally {
    release.resolve()
    stop()
  }
})

test('appending a row leaves existing sequence positions and the epoch intact', async () => {
  const { manager, path } = await fixture()
  const before = await read(manager)
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory('more', [
      makeEntry(
        sessionId,
        { type: 'notice', message: 'appended' },
        'appended',
        2
      ) as unknown as JsonValue
    ])
  } finally {
    store.close()
  }
  const after = await read(manager)
  expect(after.epoch).toBe(before.epoch)
  expect(after.entries.slice(0, -1)).toEqual(before.entries)
  expect(after.entries.at(-1)?.seq).toBe(5 * sequenceStride)
})

test('sequence slots and rows end at safe-integer capacity', () => {
  const lastRow = Math.floor(Number.MAX_SAFE_INTEGER / sequenceStride)
  expect(rowEndSequence(lastRow)).toBe(Number.MAX_SAFE_INTEGER)
  expect(rowEndSequence(lastRow + 1)).toBeUndefined()
  expect(entrySequence(1, sequenceStride)).toBeUndefined()
})

test('a page cut inside a batch resumes after its last covered entry', async () => {
  const { manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      starts: [],
      ends: [],
      raw: [],
      display: ['batch-a', 'batch-b'].map(id => ({
        type: 'event',
        key: id as import('../../keeper/record.js').SourceKey,
        event: { type: 'message.user', text: id, steer: false, at: 2 }
      }))
    })
  } finally {
    store.close()
  }
  const full = await read(manager)
  const epoch = full.epoch
  if (epoch === undefined) throw Error('No conversation epoch')
  const page = await read(manager, {
    after: { epoch, seq: rowEndSequence(4) ?? 0 },
    messages: 1
  })
  expect(page.entries).toHaveLength(1)
  expect(page.through).toBe(page.entries[0]?.seq)
  expect(
    (await read(manager, { after: { epoch, seq: page.through ?? 0 } })).entries
  ).toEqual(full.entries.slice(-1))
})

test('an empty row beyond sequence capacity leaves ID-based reads available', async () => {
  const { manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory('hidden', [{ kind: 'quit-turn', turnId: 'unused' }])
  } finally {
    store.close()
  }
  const db = new DatabaseSync(join(path, 'session.sqlite'))
  try {
    db.prepare('UPDATE history SET position = ? WHERE position = 5').run(
      Math.floor(Number.MAX_SAFE_INTEGER / sequenceStride) + 1
    )
  } finally {
    db.close()
  }
  await expect(manager.getSession({ sessionId })).rejects.toMatchObject({
    kind: 'sequence-capacity'
  })
  await expect(read(manager)).rejects.toMatchObject({
    kind: 'sequence-capacity'
  })
  await expect(
    read(manager, { after: { epoch: 'previous', seq: 0 } })
  ).rejects.toMatchObject({ kind: 'sequence-capacity' })
  await expect(
    manager.subscribe(
      { sessionId, after: { epoch: 'previous', seq: 0 } },
      () => {}
    )
  ).rejects.toMatchObject({ kind: 'sequence-capacity' })
  const legacy = await read(manager, { after: 'second' })
  expect(legacy.entries.map(entry => entry.id)).toEqual(['third'])
})
