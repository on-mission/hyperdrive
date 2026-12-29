import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { connectSessionManager } from '../../endpoint/client.js'
import { serveSessionManager } from '../../endpoint/server.js'
import { makeEntry } from '../../events/projection.js'
import type { SharedEntry } from '../../events/schema.js'
import { sequenceStride } from '../../events/sequence.js'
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

test('sequence suffixes, windows, raw and types share the canonical positions', async () => {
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
    full.entries.filter(entry => entry.type === 'notice')
  )
  const before = await read(manager, { before: 'third', messages: 1 })
  expect(before.entries).toEqual(full.entries.slice(1, 3))
  expect(before.through).toBe(full.entries[2]?.seq)
  const page = await read(manager, { after: { epoch, seq: 0 }, messages: 1 })
  expect(page.entries).toEqual(full.entries.slice(0, 1))
  expect(page.through).toBe(full.entries[0]?.seq)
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
