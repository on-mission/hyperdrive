import { rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { expect, onTestFinished, test, vi } from 'vitest'
import { connectSessionManager } from '../../endpoint/client.js'
import { serveSessionManager } from '../../endpoint/server.js'
import { createSharedProjection, makeEntry } from '../../events/projection.js'
import { readerCacheVersion } from '../../events/reader-cache.js'
import type { PublicEntry, SharedEntry } from '../../events/schema.js'
import {
  entrySequence,
  rowEndSequence,
  sequenceStride
} from '../../events/sequence.js'
import * as sequencedProjection from '../../events/sequenced-projection.js'
import { createSequencedProjection } from '../../events/sequenced-projection.js'
import type { SubscriberDrop } from '../../events/session-types.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import { createSessionFiles } from '../../host/files/session-files.js'
import {
  createSessionHistory,
  pageRows
} from '../../host/files/session-history.js'
import * as keeperHost from '../../host/host.js'
import { PackedReleases } from '../../host/packed-releases.js'
import {
  DurableSessionStore,
  openSessionStoreCount
} from '../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import type { SessionManager } from '../types.js'

const fixture = async (
  beforeOpen?: (root: string) => void,
  report?: Parameters<typeof createTestSessionManager>[0]['report']
) => {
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
  beforeOpen?.(root)
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: [],
    ...(report === undefined ? {} : { report })
  })
  onTestFinished(async () => {
    await manager.close()
  })
  return { root, manager, path }
}

const read = async (
  manager: Pick<SessionManager, 'read'>,
  input: Omit<
    Extract<Parameters<SessionManager['read']>[0], { entries?: never }>,
    'sessionId'
  > = {}
) => {
  const entries: PublicEntry[] = []
  const result = await manager.read({ sessionId, ...input }, entry => {
    entries.push(entry)
  })
  return { ...result, entries }
}

const seedReader = (path: string) => {
  const history = createSessionHistory(
    createSessionFiles({ sessionsRoot: join(path, '..') })
  )
  const view = history.snapshot(sessionId)
  const project = createSharedProjection(sessionId)
  let anchor: SharedEntry | undefined
  for (const entries of history.pages(view, { raw: false }))
    anchor = project({ ...view, entries }, false).at(-1) ?? anchor
  if (anchor === undefined) throw Error('Missing fixture anchor')
  const store = DurableSessionStore.open(path)
  try {
    store.saveReaderCache(
      {
        version: readerCacheVersion,
        sessionId,
        tail: view.tail,
        epoch: view.epoch,
        anchor,
        projection: project.checkpoint()
      },
      true
    )
  } finally {
    store.close()
  }
}

const seedMessageTail = (path: string) => {
  const history = createSessionHistory(
    createSessionFiles({ sessionsRoot: join(path, '..') })
  )
  const view = history.snapshot(sessionId)
  const project = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  let count = 0
  for (const entries of history.pages(view, { raw: 'slots' }))
    for (const _ of project.iterate({ ...view, entries })) count++
  if (project.hasPending()) throw Error('Cannot seed a held message-tail point')
  const { projection, ...sequence } = project.checkpoint()
  const store = DurableSessionStore.open(path)
  try {
    store.messageTailIndex().save({
      cursor: view.historyRevision,
      entries: count,
      messages: 0,
      lastByType: new Map(),
      checkpoint: projection,
      epoch: view.epoch,
      sequence,
      logic: 'fixture',
      prefix: '',
      savedCheckpoint: view.historyRevision
    })
  } finally {
    store.close()
  }
}

test('position replay reads the checkpoint suffix and resets without loading pages', async () => {
  const { manager, path } = await fixture(root => {
    const store = DurableSessionStore.open(join(root, 'sessions', sessionId))
    try {
      store.appendHistory(
        'prefix',
        Array.from(
          { length: 1024 },
          (_, index) =>
            makeEntry(
              sessionId,
              { type: 'notice', message: 'prefix' },
              `prefix-${index}`,
              10
            ) as JsonValue
        )
      )
    } finally {
      store.close()
    }
  })
  seedReader(path)
  const head = await read(manager, { types: ['notice'] })
  expect(head.entries.at(-1)?.id).toBe('prefix-1023')
  const history = createSessionHistory(
    createSessionFiles({
      sessionsRoot: join(path, '..')
    })
  )
  const before = history.sequenceHead(sessionId)
  const cursor = {
    epoch: before.epoch,
    seq: rowEndSequence(before.tail.entry)!
  }
  const store = DurableSessionStore.open(path)
  try {
    expect(store.readerCache()?.tail.entry).toBe(before.tail.entry)
    store.appendHistory('suffix', [
      makeEntry(
        sessionId,
        { type: 'notice', message: 'new' },
        'new',
        11
      ) as JsonValue
    ])
  } finally {
    store.close()
  }
  const open = vi.spyOn(DurableSessionStore, 'open')
  try {
    const received: PublicEntry[] = []
    const stop = await manager.subscribe(
      { sessionId, after: cursor },
      entry => {
        received.push(entry)
      }
    )
    try {
      await expect
        .poll(() => received)
        .toEqual([expect.objectContaining({ id: 'new' })])
    } finally {
      stop()
    }
    expect(open.mock.calls.length).toBeLessThan(30)
    const suffix = await read(manager, { after: cursor })
    expect(suffix.entries).toEqual(received)
    const reset = await read(manager, { after: { ...cursor, epoch: 'stale' } })
    expect(reset).toMatchObject({ reset: true, entries: [] })
  } finally {
    open.mockRestore()
  }
})

test('idle position reads and session views leave derived stores untouched', async () => {
  const original = keeperHost.createKeeperHost
  const write = vi.fn()
  const repair = vi.fn()
  const slots = vi.fn()
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => ({
      ...original(options),
      writeReaderCache: write,
      prepareHistory: repair,
      messageTailPages: slots
    }))
  onTestFinished(() => spy.mockRestore())
  const { manager } = await fixture()
  const cold = await manager.getSession({ sessionId })
  expect(cold).not.toHaveProperty('lastSeq')
  const head = await read(manager)
  expect(head.epoch).toBeDefined()
  await read(manager, { after: { epoch: head.epoch!, seq: 0 } })
  expect(await manager.getSession({ sessionId })).toHaveProperty('lastSeq')
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(write).not.toHaveBeenCalled()
  expect(repair).not.toHaveBeenCalled()
  expect(slots).not.toHaveBeenCalled()
})

test('a cancelled question lets go of a session still being repaired', async () => {
  const original = keeperHost.createKeeperHost
  const repair = vi.fn(() => new Promise<void>(() => {}))
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => ({
      ...original(options),
      prepareHistory: repair
    }))
  onTestFinished(() => spy.mockRestore())
  const { manager } = await fixture()
  for (const calls of [1, 2]) {
    const controller = new AbortController()
    const asked = manager.ask({
      sessionId,
      prompt: 'ask',
      signal: controller.signal
    })
    const cancelled = expect(asked).rejects.toMatchObject({ kind: 'cancelled' })
    // The second gets this far only once the first has let go.
    await vi.waitFor(() => expect(repair).toHaveBeenCalledTimes(calls))
    controller.abort()
    await cancelled
  }
})

test('detach closes a joined position guard', async () => {
  const original = keeperHost.createKeeperHost
  const closed = vi.fn()
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = original(options)
      return {
        ...host,
        guardHistoryEpoch(...args) {
          const guard = host.guardHistoryEpoch(...args)
          return {
            ...guard,
            close() {
              closed()
              guard.close()
            }
          }
        }
      }
    })
  onTestFinished(() => spy.mockRestore())
  const { manager } = await fixture()
  const { epoch, through } = await read(manager)
  if (epoch === undefined || through === undefined)
    throw Error('Missing position')
  closed.mockClear()
  const stop = await manager.subscribe(
    { sessionId, after: { epoch, seq: through } },
    () => {}
  )
  try {
    expect(closed).not.toHaveBeenCalled()
    await manager.detach()
    expect(closed).toHaveBeenCalledTimes(1)
  } finally {
    stop()
  }
})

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
    const observed: PublicEntry[] = []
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

const readEntryPage = async (
  manager: Pick<SessionManager, 'read'>,
  input: Omit<
    Extract<
      Parameters<SessionManager['read']>[0],
      { entries: number; after?: never }
    >,
    'sessionId'
  >
) => {
  const entries: PublicEntry[] = []
  const result = await manager.read({ sessionId, ...input }, entry => {
    entries.push(entry)
  })
  return { ...result, entries }
}

test('typed entry windows warm without walking and page by exclusive position over the wire', async () => {
  const openHost = keeperHost.createKeeperHost
  const walk = vi.fn()
  const host = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        historyPages(...args) {
          walk()
          return host.historyPages(...args)
        }
      }
    })
  onTestFinished(() => host.mockRestore())
  const published = Promise.withResolvers<void>()
  const { root, manager, path } = await fixture(undefined, ({ message }) => {
    if (
      message.startsWith('typed-release-coverage build ') &&
      message.includes('state=complete')
    )
      published.resolve()
  })
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory(
      'sparse',
      Array.from(
        { length: 660 },
        (_, i) =>
          makeEntry(
            sessionId,
            i % 200 === 0
              ? { type: 'notice', message: `notice ${i}` }
              : { type: 'message.user', text: `message ${i}`, steer: false },
            `sparse-${i}`,
            1
          ) as JsonValue
      )
    )
    store.appendHistory('usage', [
      makeEntry(
        sessionId,
        {
          type: 'usage',
          turnId: 'usage-turn',
          model: 'gpt-5.4',
          tokens: {
            input: 1,
            cachedRead: 0,
            cacheCreation: 0,
            output: 1,
            reasoning: 0,
            total: 2
          },
          cost: null,
          context: { used: null, limit: null }
        },
        'usage-entry',
        1
      ) as JsonValue
    ])
  } finally {
    store.close()
  }
  const server = await serveSessionManager(manager)
  try {
    const client = await connectSessionManager({ dataDirectory: root })
    const input = { entries: 2, types: ['notice', 'usage'] as const }
    expect(await readEntryPage(client, input)).toMatchObject({
      ready: false,
      entries: []
    })
    expect(walk).not.toHaveBeenCalled()
    const full = await read(manager)
    const matches = full.entries.filter(
      entry => entry.type === 'notice' || entry.type === 'usage'
    )
    expect(matches.at(-1)).toMatchObject({
      type: 'usage',
      modelName: expect.anything()
    })
    walk.mockClear()
    await published.promise
    expect(await readEntryPage(client, input)).toMatchObject({
      ready: true,
      older: true,
      newer: false,
      entries: matches.slice(-2)
    })
    expect(
      await readEntryPage(client, { ...input, maxDecodeBytes: 1 })
    ).toMatchObject({
      ready: true,
      older: true,
      newer: false,
      entries: matches.slice(-1)
    })
    const epoch = full.epoch!
    const before = { epoch, seq: matches.at(-2)!.seq! }
    expect(await readEntryPage(client, { ...input, before })).toMatchObject({
      ready: true,
      older: true,
      newer: true,
      entries: matches.slice(-4, -2)
    })
    expect(
      await readEntryPage(client, {
        ...input,
        before: { ...before, epoch: 'stale' }
      })
    ).toMatchObject({
      reset: true,
      epoch,
      entries: []
    })
    expect(walk).not.toHaveBeenCalled()
  } finally {
    await server.close()
  }
})

/** A page can be ready before the build that indexes it has finished. */
const coverageBuilt = (path: string) =>
  expect
    .poll(
      () => {
        const db = new DatabaseSync(join(path, 'session.sqlite'), {
          readOnly: true
        })
        try {
          const { rows } = db
            .prepare('SELECT max(position) AS rows FROM history')
            .get()!
          return (
            new PackedReleases(
              db,
              'message_tail_packed_v1_'
            ).publishedThrough() === rowEndSequence(Number(rows))
          )
        } finally {
          db.close()
        }
      },
      { timeout: 10_000 }
    )
    .toBe(true)

test('typed coverage coalesces polls and resumes without rebuilding the message tail', async () => {
  const openHost = keeperHost.createKeeperHost
  const starts: number[] = []
  const folds: number[] = []
  const host = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        messageTailPages(view, from, through, raw, options) {
          // Only a build asks for short pages.
          if (raw === 'prepare-slots')
            (options?.rowsPerPage === undefined ? folds : starts).push(from)
          return host.messageTailPages(view, from, through, raw, options)
        }
      }
    })
  onTestFinished(() => host.mockRestore())
  const { manager, path } = await fixture()
  const append = (operation: string, start: number, length: number) => {
    const store = DurableSessionStore.open(path)
    try {
      store.appendHistory(
        operation,
        Array.from(
          { length },
          (_, offset) =>
            makeEntry(
              sessionId,
              { type: 'notice', message: String(start + offset) },
              `coverage-${start + offset}`,
              1
            ) as JsonValue
        )
      )
    } finally {
      store.close()
    }
  }
  append('history', 0, 640)
  await read(manager, { messages: 1 })
  const snapshot = () => {
    const store = DurableSessionStore.open(path)
    try {
      return store.messageTailIndex().seekMetadata(0)
    } finally {
      store.close()
    }
  }
  await expect.poll(() => snapshot()?.cursor).toBeGreaterThan(512)
  const ordinary = snapshot()
  starts.length = 0

  const input = { types: ['notice'] as const, entries: 1 }
  await expect(
    Promise.all(Array.from({ length: 12 }, () => readEntryPage(manager, input)))
  ).resolves.toEqual(
    Array.from({ length: 12 }, () =>
      expect.objectContaining({ ready: false, entries: [] })
    )
  )
  expect(starts).toEqual([])
  // Read again only once the build is done. A read during it can be answered by
  // folding the tail, and the build then gives way and resumes from its last
  // save, which starts it a second time.
  await coverageBuilt(path)
  expect(starts).toEqual([0])
  expect(await readEntryPage(manager, input)).toMatchObject({
    ready: true,
    entries: [{ id: 'coverage-639' }]
  })
  expect(snapshot()).toEqual(ordinary)

  starts.length = 0
  folds.length = 0
  append('advance', 640, 1)
  expect(await readEntryPage(manager, input)).toMatchObject({
    ready: true,
    older: true,
    entries: [{ id: 'coverage-640' }]
  })
  expect(folds).toEqual([ordinary?.cursor])
  expect(starts).toEqual([])
  expect(snapshot()).toEqual(ordinary)
})

test('typed pages restore two large replay entries from distinct rows', async () => {
  const { manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory(
      'two-large-notices',
      ['older-large', 'newer-large'].map(
        id =>
          makeEntry(
            sessionId,
            { type: 'notice', message: id.repeat(800) },
            id,
            1
          ) as JsonValue
      )
    )
  } finally {
    store.close()
  }
  const full = await read(manager)
  const expected = full.entries
    .filter(entry => entry.type === 'notice')
    .slice(-2)
  expect(expected.map(entry => entry.id)).toEqual([
    'older-large',
    'newer-large'
  ])
  await expect
    .poll(() => readEntryPage(manager, { entries: 2, types: ['notice'] }), {
      timeout: 10_000
    })
    .toMatchObject({ ready: true, entries: expected })
  await coverageBuilt(path)
  const db = new DatabaseSync(join(path, 'session.sqlite'), { readOnly: true })
  try {
    const releases = new PackedReleases(db, 'message_tail_packed_v1_')
    expect(
      expected.map(
        entry => releases.before('notice', false, entry.seq! + 1, 1)[0]?.mode
      )
    ).toEqual(['replay', 'replay'])
  } finally {
    db.close()
  }
})

test('typed entries replay nearby large releases and stage payloads beyond a long hold', async () => {
  const { manager, path } = await fixture()
  const large = 'large'.repeat(1600)
  const item = (id: string, fields: object) =>
    makeEntry(sessionId, fields, id, 1) as JsonValue
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory('large-and-held', [
      item('nearby', { type: 'notice', message: large }),
      item('start', { type: 'turn.started', turnId: 'hold-turn' }),
      item('request', {
        type: 'approval.requested',
        turnId: 'hold-turn',
        approvalId: 'hold',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
        ]
      }),
      item('end', {
        type: 'turn.completed',
        turnId: 'hold-turn',
        outcome: 'completed'
      }),
      ...Array.from({ length: 530 }, (_, i) =>
        item(`held-${i}`, {
          type: 'message.user',
          text: 'held',
          steer: false
        })
      ),
      item('distant', { type: 'notice', message: large }),
      item('resolved', {
        type: 'approval.resolved',
        turnId: 'hold-turn',
        approvalId: 'hold',
        outcome: 'withdrawn'
      })
    ])
  } finally {
    store.close()
  }
  const full = await read(manager, { raw: true })
  const expected = full.entries
    .filter(entry => entry.type === 'notice')
    .slice(-2)
  expect(expected.map(entry => entry.id)).toEqual(['nearby', 'distant'])
  await expect
    .poll(() => readEntryPage(manager, { entries: 2, types: ['notice'] }), {
      timeout: 10_000
    })
    .toMatchObject({ ready: true, entries: expected })
  await coverageBuilt(path)
  const check = new DatabaseSync(join(path, 'session.sqlite'), {
    readOnly: true
  })
  try {
    const releases = new PackedReleases(check, 'message_tail_packed_v1_')
    expect(
      expected.map(
        entry => releases.before('notice', false, entry.seq! + 1, 1)[0]?.mode
      )
    ).toEqual(['replay', 'payload'])
  } finally {
    check.close()
  }
})

test('typed raw entry windows restore the saved frame and exclude healthy raw slots from display', async () => {
  const { root, manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'tail-raw' as SourceKey,
          at: 10,
          label: 'vendor',
          frame: { text: 'complete vendor payload' }
        }
      ],
      ends: []
    })
  } finally {
    store.close()
  }
  const full = await read(manager, { raw: true })
  const raw = full.entries.filter(entry => entry.type === 'raw')
  expect(raw).toHaveLength(1)
  await expect
    .poll(() =>
      readEntryPage(manager, { entries: 2, types: ['raw'], raw: true })
    )
    .toMatchObject({ ready: true, entries: raw })
  expect(
    await readEntryPage(manager, { entries: 2, types: ['raw'] })
  ).toMatchObject({ ready: true, entries: [] })
  await manager.close()
  const reopened = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  try {
    expect(
      await readEntryPage(reopened, { entries: 2, types: ['raw'], raw: true })
    ).toMatchObject({ ready: true, entries: raw })
  } finally {
    await reopened.close()
  }
})

test('typed raw pages decode each source row once and yield between rows', async () => {
  const { manager, path } = await fixture()
  const frame = (key: string, text: string) => ({
    type: 'raw' as const,
    key: key as SourceKey,
    at: 10,
    label: 'vendor',
    frame: { text }
  })
  const store = DurableSessionStore.open(path)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        frame('large-unreturned', 'x'.repeat(1024 * 1024)),
        ...Array.from({ length: 40 }, (_, i) =>
          frame(`tiny-${i}`, `frame ${i}`)
        )
      ],
      ends: []
    })
    await store.commit({
      savedSeq: 2,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [frame('later-frame', 'later')],
      ends: []
    })
  } finally {
    store.close()
  }

  const expected = (await read(manager, { raw: true })).entries
    .filter(entry => entry.type === 'raw')
    .slice(-41)
  const input = { entries: 41, types: ['raw'] as const, raw: true }
  await expect
    .poll(() => readEntryPage(manager, input), { timeout: 10_000 })
    .toMatchObject({
      ready: true,
      older: true,
      entries: expected
    })

  await coverageBuilt(path)
  const historyRange = DurableSessionStore.prototype.historyRange
  const decoded: number[] = []
  let yielded = false
  const range = vi
    .spyOn(DurableSessionStore.prototype, 'historyRange')
    .mockImplementation(function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      if (args[2] === true) {
        const [, through] = args
        if (decoded.length === 0)
          setImmediate(() => {
            yielded = true
          })
        else if (through !== decoded[0]) expect(yielded).toBe(true)
        decoded.push(through!)
      }
      return historyRange.apply(this, args)
    })
  try {
    const result = await readEntryPage(manager, input)
    expect(result).toMatchObject({
      ready: true,
      older: true,
      entries: expected
    })
    // The large source is covered by exact exceptional payloads. Only the
    // later, small batch needs to be opened during delivery.
    expect(decoded).toEqual([6])
  } finally {
    range.mockRestore()
  }
})

const observeEndWatch = () => {
  const openHost = keeperHost.createKeeperHost
  let wake: (() => void) | undefined
  const pages = vi.fn()
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      wake = () => options.onSteer?.(sessionId)
      const host = openHost(options)
      return {
        ...host,
        historyPages(...args) {
          pages(...args)
          return host.historyPages(...args)
        },
        readLiveHistoryNear(...args) {
          pages()
          return host.readLiveHistoryNear(...args)
        },
        readLiveHistory(...args) {
          pages()
          return host.readLiveHistory(...args)
        }
      }
    })
  onTestFinished(() => spy.mockRestore())
  return { pages, publish: () => wake?.() }
}

test.each([
  'local',
  'served'
] as const)('an end watch admits without replay and delivers later rows over the %s API', async mode => {
  const { pages, publish } = observeEndWatch()
  const { root, manager, path } = await fixture()
  const server =
    mode === 'served' ? await serveSessionManager(manager) : undefined
  try {
    const client =
      server === undefined
        ? manager
        : await connectSessionManager({ dataDirectory: root })
    const entries: PublicEntry[] = []
    const onPosition = vi.fn()
    const stop = await client.subscribe(
      { sessionId, after: 'end', raw: true, onPosition },
      entry => {
        entries.push(entry)
      }
    )
    try {
      expect(stop.epoch).toEqual(expect.any(String))
      expect(stop.through).toBe(rowEndSequence(4))
      expect(onPosition).toHaveBeenCalledWith({
        epoch: stop.epoch,
        through: stop.through
      })
      expect(pages).not.toHaveBeenCalled()
      expect(entries).toEqual([])
      const store = DurableSessionStore.open(path)
      try {
        store.appendHistory('new', [
          makeEntry(
            sessionId,
            { type: 'notice', message: 'new' },
            'new',
            2
          ) as JsonValue
        ])
      } finally {
        store.close()
      }
      publish()
      await expect
        .poll(() => entries.map(({ id, seq }) => ({ id, seq })))
        .toEqual([{ id: 'new', seq: 5 * sequenceStride }])
    } finally {
      stop()
    }
  } finally {
    await server?.close()
  }
})

test.each([
  'without a checkpoint',
  'from a message-tail checkpoint'
] as const)('an end watch delivers held entries released after admission %s', async source => {
  const { publish } = observeEndWatch()
  const { manager, path } = await fixture(root => {
    const path = join(root, 'sessions', sessionId)
    if (source === 'from a message-tail checkpoint') seedMessageTail(path)
    const store = DurableSessionStore.open(path)
    try {
      store.appendHistory('hold', [
        makeEntry(
          sessionId,
          { type: 'turn.started', turnId: 'turn' },
          'turn',
          2
        ),
        makeEntry(
          sessionId,
          {
            type: 'approval.requested',
            turnId: 'turn',
            approvalId: 'approval',
            subject: { kind: 'command', command: 'pwd' },
            choices: [
              {
                id: 'allow',
                origin: 'request',
                effect: 'approve',
                scope: 'once'
              }
            ]
          },
          'approval',
          3
        ),
        makeEntry(
          sessionId,
          { type: 'turn.completed', turnId: 'turn', outcome: 'completed' },
          'held-end',
          4
        ),
        makeEntry(sessionId, { type: 'notice', message: 'held' }, 'held', 5)
      ] as JsonValue[])
    } finally {
      store.close()
    }
  })
  const store = DurableSessionStore.open(path)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'held-vendor' as SourceKey,
          at: 5,
          label: 'vendor output',
          frame: { output: 'preserved' }
        }
      ],
      ends: []
    })
  } finally {
    store.close()
  }
  const decode = vi.spyOn(
    DurableSessionStore.prototype as unknown as {
      decodeRawHistory(): Uint8Array
    },
    'decodeRawHistory'
  )
  onTestFinished(() => decode.mockRestore())
  const entries: PublicEntry[] = []
  const stop = await manager.subscribe(
    {
      sessionId,
      after: 'end',
      raw: true,
      onPosition(position) {
        expect(position.through).toBe(rowEndSequence(9))
        expect(decode).not.toHaveBeenCalled()
        const store = DurableSessionStore.open(path)
        try {
          store.appendHistory('release', [
            makeEntry(
              sessionId,
              {
                type: 'approval.resolved',
                turnId: 'turn',
                approvalId: 'approval',
                outcome: 'withdrawn'
              },
              'release',
              6
            ) as JsonValue
          ])
        } finally {
          store.close()
        }
        publish()
      }
    },
    entry => {
      entries.push(entry)
    }
  )
  try {
    await expect
      .poll(() => entries.find(entry => entry.type === 'raw'))
      .toMatchObject({
        at: 5,
        label: 'vendor output',
        frame: { output: 'preserved' }
      })
    // The old slot gets decoded once, only to deliver the released raw frame.
    expect(decode).toHaveBeenCalledTimes(1)
    const full = await read(manager, { raw: true })
    const suffix = full.entries.filter(
      entry => (entry.seq ?? 0) > stop.through!
    )
    expect(suffix.map(entry => entry.id)).toEqual(
      expect.arrayContaining(['held-end', 'held', 'release'])
    )
    await expect.poll(() => entries).toEqual(suffix)
  } finally {
    stop()
  }
})

test.each([
  'reader',
  'message-tail',
  'sequence'
] as const)('end-watch priming starts from the newest compatible %s checkpoint', async newest => {
  const { pages, publish } = observeEndWatch()
  const { manager, path } = await fixture()
  if (newest === 'message-tail') seedMessageTail(path)
  else seedReader(path)
  const store = DurableSessionStore.open(path)
  const append = (id: string) =>
    store.appendHistory(id, [
      makeEntry(sessionId, { type: 'notice', message: id }, id, 2) as JsonValue
    ])
  try {
    expect(store.readerCache()?.tail.entry).toBe(
      newest === 'message-tail' ? undefined : 4
    )
    append('between')
    if (newest === 'sequence') await read(manager)
    pages.mockClear()
    const received: string[] = []
    const stop = await manager.subscribe({ sessionId, after: 'end' }, entry => {
      received.push(entry.id)
    })
    try {
      expect(pages).not.toHaveBeenCalled()
      append('after-end')
      if (newest === 'message-tail') seedMessageTail(path)
      publish()
      await expect.poll(() => received).toEqual(['after-end'])
      const priming = pages.mock.calls.filter(
        ([view, options]) => view?.through === 5 && options?.raw === 'slots'
      )
      if (newest !== 'sequence')
        expect(priming.map(([, options]) => options?.after.entry)).toEqual([4])
      else expect(priming).toHaveLength(0)
    } finally {
      stop()
    }
  } finally {
    store.close()
  }
})

test('an idle end watch holds no store connection', async () => {
  const { manager } = await fixture()
  expect(openSessionStoreCount()).toBe(0)
  const stop = await manager.subscribe({ sessionId, after: 'end' }, () => {})
  try {
    expect(openSessionStoreCount()).toBe(0)
  } finally {
    stop()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('an end watch keeps one store open across a delivery and releases it after', async () => {
  const { publish } = observeEndWatch()
  const { manager, path } = await fixture()
  const seen: number[] = []
  const received: string[] = []
  const stop = await manager.subscribe({ sessionId, after: 'end' }, entry => {
    seen.push(openSessionStoreCount())
    received.push(entry.id)
  })
  try {
    expect(openSessionStoreCount()).toBe(0)
    const store = DurableSessionStore.open(path)
    try {
      for (const id of ['one', 'two', 'three'])
        store.appendHistory(id, [
          makeEntry(
            sessionId,
            { type: 'notice', message: id },
            id,
            2
          ) as JsonValue
        ])
    } finally {
      store.close()
    }
    publish()
    await expect.poll(() => received).toEqual(['one', 'two', 'three'])
    // The first entry can overlap the publish read. Later entries keep the
    // same pinned guard, and the watch releases it once the queue is empty.
    expect(seen.length).toBe(3)
    expect(seen.every(count => count > 0)).toBe(true)
    expect(seen[1]).toBeLessThanOrEqual(seen[0] ?? 0)
    expect(seen[2]).toBe(seen[1])
    await expect.poll(() => openSessionStoreCount()).toBe(0)
  } finally {
    stop()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('an end watch drops on epoch change even without a matching entry', async () => {
  const { publish } = observeEndWatch()
  const { manager, path } = await fixture()
  const dropped = vi.fn()
  const listener = vi.fn()
  const stop = await manager.subscribe(
    { sessionId, after: 'end', types: ['notice'], onDrop: dropped },
    listener
  )
  try {
    const db = new DatabaseSync(join(path, 'session.sqlite'))
    try {
      db.exec('UPDATE history SET value = value WHERE position = 1')
    } finally {
      db.close()
    }
    publish()
    await expect
      .poll(() => dropped.mock.calls)
      .toEqual([
        [{ reason: 'epoch-changed', lastEventId: null, lastCursor: null }]
      ])
    expect(listener).not.toHaveBeenCalled()
  } finally {
    stop()
  }
})

test('served session heads distinguish unknown, empty and known positions', async () => {
  const emptyId = 'empty-sequence-head' as SessionId
  const { manager, root } = await fixture(root => {
    DurableSessionStore.create(
      join(root, 'sessions', emptyId),
      fixtureDefinition(emptyId, incarnation, {}, { hash: '', tools: [] })
    ).close()
  })
  const server = await serveSessionManager(manager)
  try {
    const remote = await connectSessionManager({ dataDirectory: root })
    const cold = await remote.getSession({ sessionId })
    expect(cold).not.toHaveProperty('lastSeq')
    expect(cold.lastEntryId).toBeNull()
    expect(await remote.getSession({ sessionId: emptyId })).toMatchObject({
      lastSeq: null,
      lastEntryId: null
    })
    await read(remote)
    await expect
      .poll(() => remote.getSession({ sessionId }))
      .toMatchObject({
        lastSeq: 4 * sequenceStride,
        lastEntryId: 'third'
      })
  } finally {
    await server.close()
  }
})

test('getSession only reports a sequence head established by a position read', async () => {
  const { manager, path } = await fixture()
  const lastSeq = async () => {
    const view = await manager.getSession({ sessionId })
    return 'lastSeq' in view ? view.lastSeq : undefined
  }
  expect(await lastSeq()).toBeUndefined()
  await read(manager)
  expect(await lastSeq()).toBe(4 * sequenceStride)
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory('appended', [
      makeEntry(
        sessionId,
        { type: 'notice', message: 'next' },
        'next',
        2
      ) as JsonValue
    ])
  } finally {
    store.close()
  }
  expect(await lastSeq()).toBeUndefined()
  await read(manager)
  expect(await lastSeq()).toBe(5 * sequenceStride)
})

test('getSession returns before reading history with an invalid reader cache', async () => {
  const openHost = keeperHost.createKeeperHost
  let historyReads = 0
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        historyPages(...args) {
          historyReads++
          return host.historyPages(...args)
        },
        readLiveHistoryNear(...args) {
          historyReads++
          return host.readLiveHistoryNear(...args)
        }
      }
    })
  onTestFinished(() => spy.mockRestore())
  const { manager, path } = await fixture(root => {
    const path = join(root, 'sessions', sessionId)
    const store = DurableSessionStore.open(path)
    try {
      store.appendHistory('start', [
        makeEntry(
          sessionId,
          {
            type: 'turn.started',
            turnId: 'turn',
            startedBy: { kind: 'vendor' }
          },
          'started',
          2
        ) as JsonValue,
        makeEntry(
          sessionId,
          { type: 'notice', message: 'last' },
          'last',
          3
        ) as JsonValue
      ])
    } finally {
      store.close()
    }
    const db = new DatabaseSync(join(path, 'session.sqlite'))
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS reader_cache_v2 (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, value BLOB NOT NULL)'
      )
      db.prepare('INSERT INTO reader_cache_v2 VALUES (1, 6, ?)').run(
        serialize({ version: 'old' })
      )
    } finally {
      db.close()
    }
  })
  const get = () => manager.getSession({ sessionId })
  const cold = await get()
  expect(cold).toMatchObject({ lastEntryId: null })
  expect(cold).not.toHaveProperty('lastSeq')
  expect(historyReads).toBe(0)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(await get()).toMatchObject({ lastEntryId: null })
  expect(historyReads).toBe(0)
  await read(manager)
  expect(await get()).toMatchObject({ lastEntryId: 'last' })
  expect(historyReads).toBe(1)
  const store = DurableSessionStore.open(path)
  try {
    expect(store.readerCache()).toBeUndefined()
  } finally {
    store.close()
  }
})

test('getSession retains the last turn sequence when the read snapshot falls behind an append', async () => {
  const { manager, path } = await fixture()
  let store: DurableSessionStore<JsonValue> | undefined =
    DurableSessionStore.open(path)
  try {
    store!.appendHistory('turn', [
      makeEntry(
        sessionId,
        { type: 'turn.started', turnId: 'turn', startedBy: { kind: 'vendor' } },
        'started',
        2
      ) as JsonValue,
      makeEntry(
        sessionId,
        { type: 'turn.completed', turnId: 'turn', outcome: 'completed' },
        'completed',
        3
      ) as JsonValue
    ])
    let last: PublicEntry | undefined
    let anchor: string | undefined
    await manager.read({ sessionId }, entry => {
      anchor = entry.id
      if (entry.type !== 'turn.completed') return
      last = entry
      store!.appendHistory('late', [
        makeEntry(
          sessionId,
          { type: 'notice', message: 'after the read snapshot' },
          'late',
          4
        ) as JsonValue
      ])
    })
    expect(last).toMatchObject({ id: 'completed', seq: 6 * sequenceStride })
    const session = await manager.getSession({ sessionId })
    expect(session).toMatchObject({ lastTurn: last })
    expect(session).not.toHaveProperty('lastSeq')
    expect(session.lastEntryId).toBe(anchor)

    // Changes to saved history invalidate even a matching completion ID.
    store!.close()
    store = undefined
    const db = new DatabaseSync(join(path, 'session.sqlite'))
    try {
      db.exec('UPDATE history SET value = value WHERE position = 1')
    } finally {
      db.close()
    }
    expect(
      (await manager.getSession({ sessionId })).lastTurn?.seq
    ).toBeUndefined()
  } finally {
    store?.close()
  }
})

test('getSession reports the exact released entry at lastSeq, including raw-only appends', async () => {
  const { manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory('open', [
      makeEntry(
        sessionId,
        { type: 'turn.started', turnId: 'turn', startedBy: { kind: 'vendor' } },
        'started',
        2
      ) as JsonValue,
      makeEntry(
        sessionId,
        {
          type: 'approval.requested',
          turnId: 'turn',
          approvalId: 'approval',
          subject: { kind: 'command', command: 'pwd' },
          choices: [
            { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
          ]
        },
        'requested',
        3
      ) as JsonValue,
      makeEntry(
        sessionId,
        { type: 'turn.completed', turnId: 'turn', outcome: 'completed' },
        'held-completion',
        4
      ) as JsonValue
    ])
    const check = async () => {
      const full = await read(manager, { raw: true })
      const last = full.entries.at(-1)!
      const decode = vi.spyOn(
        DurableSessionStore.prototype as unknown as {
          decodeRawHistory(): Uint8Array
        },
        'decodeRawHistory'
      )
      try {
        expect(await manager.getSession({ sessionId })).toMatchObject({
          lastEntryId: last.id,
          lastSeq: last.seq
        })
        expect(decode).not.toHaveBeenCalled()
      } finally {
        decode.mockRestore()
      }
      return full.entries
    }
    expect((await check()).some(entry => entry.type === 'raw')).toBe(false)
    await store.commit({
      savedSeq: 1,
      activeTurnId: 'turn',
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'raw-appended' as SourceKey,
          at: 4,
          frame: { output: 'raw' }
        }
      ],
      ends: []
    })
    expect((await check()).some(entry => entry.type === 'raw')).toBe(false)
    store.appendHistory('resolved', [
      makeEntry(
        sessionId,
        {
          type: 'approval.resolved',
          turnId: 'turn',
          approvalId: 'approval',
          outcome: 'withdrawn'
        },
        'resolved',
        5
      ) as JsonValue
    ])
    expect((await check()).at(-1)).toMatchObject({ type: 'raw' })
  } finally {
    store.close()
  }
})

const promotedFixture = (root: string) => {
  const files = createSessionFiles({ sessionsRoot: join(root, 'sessions') })
  const history = createSessionHistory(files)
  const archived = 'archived' as Incarnation
  const active = 'active' as Incarnation
  for (const [from, to] of [
    [incarnation, archived],
    [archived, active]
  ] as const) {
    const before = history.snapshot(sessionId)
    const definition = { ...before.definition, incarnation: to }
    const store = DurableSessionStore.create(
      files.incarnation(sessionId, to),
      definition
    )
    try {
      store.appendHistory(to, [
        makeEntry(
          sessionId,
          { type: 'notice', message: to },
          to,
          2
        ) as JsonValue
      ])
    } finally {
      store.close()
    }
    files.withIndex(sessionId, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId,
            operationId: to,
            expected: {
              incarnation: from,
              historyRevision: before.historyRevision
            },
            mode: { kind: 'fresh' },
            historyChange: { kind: 'replacement' }
          },
          definition,
          result: { from, to, status: 'confirmed' },
          step: 'committed'
        },
        before.historyRevision + 1,
        false
      )
    )
  }
  return { files, history, archived }
}

test('archive loss warms the effective sequence head once and preserves the warm fast path', async () => {
  const openHost = keeperHost.createKeeperHost
  let pageReads = 0
  let cacheReads = 0
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        historyPages(...args) {
          pageReads++
          return host.historyPages(...args)
        },
        readReaderCache(...args) {
          cacheReads++
          return host.readReaderCache(...args)
        }
      }
    })
  onTestFinished(() => spy.mockRestore())
  let priorEpoch: string | undefined
  const { manager } = await fixture(root => {
    const { files, history, archived } = promotedFixture(root)
    priorEpoch = history.epoch(sessionId)
    rmSync(files.incarnation(sessionId, archived), { recursive: true })
  })
  const view = () => manager.getSession({ sessionId })
  expect(await view()).not.toHaveProperty('lastSeq')
  await read(manager)
  await expect
    .poll(view)
    .toMatchObject({ lastSeq: 6 * sequenceStride, lastEntryId: 'active' })
  expect(await view()).not.toMatchObject({ epoch: priorEpoch })
  const pages = pageReads
  const caches = cacheReads
  expect(await view()).toMatchObject({ lastSeq: 6 * sequenceStride })
  expect(pageReads).toBe(pages)
  expect(cacheReads).toBe(caches)
  const full = await read(manager)
  expect(await view()).toMatchObject({
    epoch: full.epoch,
    lastSeq: full.entries.at(-1)?.seq
  })
})

test('retired rows beyond their own promotion cutoffs do not move the sequence head', async () => {
  let epoch: string | undefined
  const { manager } = await fixture(root => {
    const { files, history, archived } = promotedFixture(root)
    epoch = history.epoch(sessionId)
    for (const path of [
      files.root(sessionId),
      files.incarnation(sessionId, archived)
    ]) {
      const retired = DurableSessionStore.open(path)
      try {
        retired.appendHistory('late-retired-row', [
          makeEntry(
            sessionId,
            { type: 'notice', message: 'late' },
            'late',
            3
          ) as JsonValue
        ])
      } finally {
        retired.close()
      }
    }
    const snapshot = history.snapshot(sessionId)
    expect(snapshot.segments.map(({ base, last }) => ({ base, last }))).toEqual(
      [
        { base: 0, last: 4 },
        { base: 5, last: 1 },
        { base: 7, last: 1 }
      ]
    )
    expect(history.sequenceHead(sessionId)).toEqual({
      epoch,
      tail: snapshot.tail,
      version: snapshot.version
    })
  })
  const full = await read(manager)
  expect(full.epoch).toBe(epoch)
  expect(full.through).toBe(rowEndSequence(8))
  expect(full.entries.map(entry => entry.id)).not.toContain('late')
  expect(full.entries.find(entry => entry.id === 'archived')?.seq).toBe(
    6 * sequenceStride
  )
  expect(full.entries.at(-1)).toMatchObject({
    id: 'active',
    seq: 8 * sequenceStride
  })
  expect(await manager.getSession({ sessionId })).toMatchObject({
    epoch,
    lastSeq: 8 * sequenceStride,
    lastEntryId: 'active'
  })
})

test.each([
  false,
  true
])('a rewrite during delivery stops at the correct boundary (position read: %s)', async position => {
  const { root, manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory(
      'pages',
      Array.from(
        { length: pageRows * 2 },
        (_, i) =>
          makeEntry(
            sessionId,
            { type: 'notice', message: 'saved' },
            `row-${i}`,
            1
          ) as JsonValue
      )
    )
  } finally {
    store.close()
  }
  const history = createSessionHistory(
    createSessionFiles({ sessionsRoot: join(root, 'sessions') })
  )
  const { epoch } = history.snapshot(sessionId)
  const seen: PublicEntry[] = []
  const range = vi.spyOn(
    DurableSessionStore.prototype,
    position ? 'historyPart' : 'historyRange'
  )
  try {
    await expect(
      manager.read(
        { sessionId, ...(position ? { after: { epoch, seq: 0 } } : {}) },
        async entry => {
          seen.push(entry)
          if (seen.length !== 1) return
          await Promise.resolve()
          const db = new DatabaseSync(join(path, 'session.sqlite'))
          try {
            db.exec('UPDATE history SET value = value WHERE position = 1')
          } finally {
            db.close()
          }
        }
      )
    ).rejects.toThrow('The conversation changed during the read.')
    expect(seen).toHaveLength(position ? 1 : pageRows)
    expect(
      range.mock.calls.some(
        ([from, , raw]) => raw === 'slots' && from >= pageRows
      )
    ).toBe(false)
  } finally {
    range.mockRestore()
  }
})

test('a full read checks the epoch per page with a synchronous consumer', async () => {
  const { manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory(
      'pages',
      Array.from(
        { length: pageRows * 3 },
        (_, i) =>
          makeEntry(
            sessionId,
            { type: 'notice', message: 'saved' },
            `row-${i}`,
            1
          ) as JsonValue
      )
    )
  } finally {
    store.close()
  }
  const check = vi.spyOn(DurableSessionStore.prototype, 'historyDataVersion')
  try {
    const result = await read(manager)
    expect(result.entries).toHaveLength(pageRows * 3 + 4)
    expect(check.mock.calls.length).toBeLessThan(20)
  } finally {
    check.mockRestore()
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
  const received: PublicEntry[] = []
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

test('bounded position reads resume within a row and count only matching entries over the wire', async () => {
  const { root, manager, path } = await fixture()
  const store = DurableSessionStore.open(path)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      ends: [],
      raw: [],
      display: ['a', 'b', 'c'].map(id => ({
        type: 'event',
        key: id as SourceKey,
        event:
          id === 'b'
            ? { type: 'notice', message: id, at: 2 }
            : { type: 'message.user', text: id, steer: false, at: 2 }
      }))
    })
  } finally {
    store.close()
  }
  const server = await serveSessionManager(manager)
  try {
    const remote = await connectSessionManager({ dataDirectory: root })
    const canonical = await read(manager)
    if (canonical.epoch === undefined) throw Error('No epoch')
    const epoch = canonical.epoch
    const query = async (seq: number, entries: number, inputEpoch = epoch) => {
      const delivered: PublicEntry[] = []
      const result = await remote.read(
        {
          sessionId,
          after: { epoch: inputEpoch, seq },
          entries,
          types: ['message.user']
        },
        entry => {
          delivered.push(entry)
        }
      )
      return { ...result, delivered }
    }
    const expected = canonical.entries
      .slice(-3)
      .filter(entry => entry.type === 'message.user')
    const first = await query(rowEndSequence(4) ?? 0, 1)
    expect(first).toMatchObject({
      newer: true,
      through: expected[0]?.seq,
      delivered: expected.slice(0, 1)
    })
    const second = await query(first.through ?? 0, 1)
    expect(second).toMatchObject({
      newer: false,
      through: expected[1]?.seq,
      delivered: expected.slice(1)
    })
    expect(await query(second.through ?? 0, 1)).toMatchObject({
      newer: false,
      through: canonical.through,
      delivered: []
    })
    expect(await query(0, 1, 'old-epoch')).toMatchObject({
      reset: true,
      delivered: []
    })
  } finally {
    await server.close()
  }
})

test.each([
  false,
  true
])('slow position suffixes report their path and materialized rows (checkpoint: %s)', async seeded => {
  const notes: string[] = []
  const { manager, path } = await fixture(
    root => {
      if (seeded) seedMessageTail(join(root, 'sessions', sessionId))
    },
    note => notes.push(note.message)
  )
  const snapshot = await manager.getSession({ sessionId })
  const epoch = 'epoch' in snapshot ? snapshot.epoch : undefined
  if (epoch === undefined) throw Error('No epoch')
  const store = DurableSessionStore.open(path)
  try {
    store.appendHistory('later', [
      makeEntry(sessionId, { type: 'notice', message: 'later' }, 'later', 2)
    ] as JsonValue[])
  } finally {
    store.close()
  }
  let clock = 0
  const time = vi.spyOn(performance, 'now').mockImplementation(() => clock)
  try {
    const after = { epoch, seq: rowEndSequence(4) ?? 0 }
    await manager.read({ sessionId, after }, () => {
      clock += 499
    })
    const reports = () =>
      notes.filter(note => note.startsWith('Slow store work after-read '))
    expect(reports()).toEqual([])
    await manager.read({ sessionId, after }, () => {
      clock += 500
    })
    expect(reports()).toEqual([
      expect.stringContaining(
        seeded
          ? 'path=checkpoint rowsWalked=1 fromRow=4 headRow=5'
          : 'path=whole-walk reason=no-checkpoint rowsWalked=5 fromRow=0 headRow=5'
      )
    ])
    expect(reports()[0]).toContain('wallMs=500.0')
  } finally {
    time.mockRestore()
  }
})

test('a capped position read stops at its first page and cannot publish a partial head', async () => {
  const { manager } = await fixture(root => {
    const store = DurableSessionStore.open(join(root, 'sessions', sessionId))
    try {
      store.appendHistory(
        'many',
        Array.from({ length: pageRows * 3 }, (_, i) =>
          makeEntry(
            sessionId,
            { type: 'notice', message: String(i) },
            `many-${i}`,
            2
          )
        ) as JsonValue[]
      )
    } finally {
      store.close()
    }
  })
  const state = await manager.getSession({ sessionId })
  const epoch = 'epoch' in state ? state.epoch : undefined
  if (epoch === undefined) throw Error('No epoch')
  const readRows = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  try {
    const delivered: PublicEntry[] = []
    const page = await manager.read(
      { sessionId, after: { epoch, seq: 0 }, entries: 1 },
      entry => {
        delivered.push(entry)
      }
    )
    expect(page).toMatchObject({ newer: true, through: delivered[0]?.seq })
    expect(delivered).toHaveLength(1)
    expect(readRows).toHaveBeenCalledTimes(1)
    expect(await manager.getSession({ sessionId })).not.toHaveProperty(
      'lastSeq'
    )
  } finally {
    readRows.mockRestore()
  }
})

test('only the first cold entry page walks the prefix', async () => {
  const { manager } = await fixture(root => {
    const store = DurableSessionStore.open(join(root, 'sessions', sessionId))
    try {
      store.appendHistory(
        'cold-tail',
        Array.from({ length: pageRows * 3 }, (_, index) =>
          makeEntry(
            sessionId,
            { type: 'notice', message: String(index) },
            `cold-${index}`,
            2
          )
        ) as JsonValue[]
      )
    } finally {
      store.close()
    }
  })
  const state = await manager.getSession({ sessionId })
  const epoch = 'epoch' in state ? state.epoch : undefined
  if (epoch === undefined) throw Error('No epoch')
  const readRows = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  try {
    let through = rowEndSequence(pageRows * 2) ?? 0
    const delivered: PublicEntry[] = []
    for (let i = 0; i < 3; i++) {
      readRows.mockClear()
      const result = await manager.read(
        { sessionId, entries: 1, after: { epoch, seq: through } },
        entry => {
          delivered.push(entry)
        }
      )
      const seq = (pageRows * 2 + 1 + i) * sequenceStride
      expect(result).toMatchObject({ newer: true, through: seq })
      expect(delivered.at(-1)).toMatchObject({
        id: `cold-${pageRows * 2 - 4 + i}`,
        seq
      })
      expect(readRows.mock.calls.map(([from]) => from)).toEqual(
        i === 0 ? [0, pageRows, pageRows * 2] : [pageRows * 2 + 1 + i]
      )
      through = seq
    }
    expect(delivered).toHaveLength(3)
  } finally {
    readRows.mockRestore()
  }
})

test('a large released approval hold is not retained between capped pages', async () => {
  const { manager } = await fixture(root => {
    const store = DurableSessionStore.open(join(root, 'sessions', sessionId))
    const item = (id: string, fields: object) =>
      makeEntry(sessionId, fields, id, 1) as JsonValue
    try {
      store.appendHistory('held-suffix', [
        item('start', { type: 'turn.started', turnId: 'held-turn' }),
        item('request', {
          type: 'approval.requested',
          turnId: 'held-turn',
          approvalId: 'hold',
          subject: { kind: 'command', command: 'pwd' },
          choices: [
            { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
          ]
        }),
        item('end', {
          type: 'turn.completed',
          turnId: 'held-turn',
          outcome: 'completed'
        }),
        ...Array.from({ length: 24 }, (_, i) =>
          item(`held-${i}`, {
            type: 'message.user',
            text: 'held'.repeat(8192),
            steer: false
          })
        ),
        item('resolved', {
          type: 'approval.resolved',
          turnId: 'held-turn',
          approvalId: 'hold',
          outcome: 'withdrawn'
        })
      ])
    } finally {
      store.close()
    }
  })
  const session = await manager.getSession({ sessionId })
  const epoch = 'epoch' in session ? session.epoch : undefined
  if (epoch === undefined) throw Error('No epoch')
  const ranges = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  try {
    const delivered: string[] = []
    const nextPage = (seq: number) =>
      manager.read(
        {
          sessionId,
          after: { epoch, seq },
          entries: 1,
          types: ['message.user']
        },
        entry => {
          delivered.push(entry.id)
        }
      )
    const first = await nextPage(rowEndSequence(4) ?? 0)
    expect(first.newer).toBe(true)
    ranges.mockClear()
    const second = await nextPage(first.through ?? 0)
    expect(second.newer).toBe(true)
    expect(delivered).toEqual(['held-0', 'held-1'])
    expect(ranges.mock.calls[0]?.[0]).toBe(0)
  } finally {
    ranges.mockRestore()
  }
})

test('a capped page does not save its fold after history appends in delivery', async () => {
  const { manager, path } = await fixture()
  const session = await manager.getSession({ sessionId })
  const epoch = 'epoch' in session ? session.epoch : undefined
  if (epoch === undefined) throw Error('No epoch')
  const estimate = vi.fn()
  const create = sequencedProjection.createSequencedProjection
  const spy = vi
    .spyOn(sequencedProjection, 'createSequencedProjection')
    .mockImplementation((...args) => {
      const projection = create(...args)
      return {
        ...projection,
        fitsRetainedBytes(...check) {
          estimate()
          return projection.fitsRetainedBytes(...check)
        }
      }
    })
  try {
    const started = Promise.withResolvers<void>()
    const appended = Promise.withResolvers<void>()
    const delivered: string[] = []
    const page = manager.read(
      { sessionId, after: { epoch, seq: 0 }, entries: 1 },
      async entry => {
        delivered.push(entry.id)
        started.resolve()
        await appended.promise
      }
    )
    await started.promise
    const store = DurableSessionStore.open(path)
    try {
      store.appendHistory('during-callback', [
        makeEntry(
          sessionId,
          { type: 'notice', message: 'appended' },
          'later',
          2
        )
      ] as JsonValue[])
    } finally {
      store.close()
      appended.resolve()
    }
    const result = await page
    expect(result).toMatchObject({ newer: true, through: sequenceStride })
    expect(delivered).toEqual(['first'])
    expect(estimate).not.toHaveBeenCalled()
    expect(
      (
        await read(manager, { after: { epoch, seq: result.through ?? 0 } })
      ).entries.map(entry => entry.id)
    ).toEqual(['notice', 'second', 'third', 'later'])
  } finally {
    spy.mockRestore()
  }
})

test('a compatible published checkpoint replaces a cold pagination fold', async () => {
  const { manager, path } = await fixture(root => {
    const store = DurableSessionStore.open(join(root, 'sessions', sessionId))
    try {
      store.appendHistory(
        'many',
        Array.from({ length: 520 }, (_, i) =>
          makeEntry(
            sessionId,
            { type: 'notice', message: String(i) },
            `tail-${i}`,
            2
          )
        ) as JsonValue[]
      )
    } finally {
      store.close()
    }
  })
  const session = await manager.getSession({ sessionId })
  const epoch = 'epoch' in session ? session.epoch : undefined
  if (epoch === undefined) throw Error('No epoch')
  const first = await manager.read(
    { sessionId, after: { epoch, seq: rowEndSequence(514) ?? 0 }, entries: 1 },
    () => {}
  )
  expect(first.newer).toBe(true)
  await expect
    .poll(() => {
      const store = DurableSessionStore.open(path)
      try {
        return store.messageTailIndex().seekMetadata(512)?.complete
      } finally {
        store.close()
      }
    })
    .toBe(true)
  const ranges = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  try {
    const delivered: string[] = []
    await manager.read(
      { sessionId, after: { epoch, seq: first.through ?? 0 }, entries: 1 },
      entry => {
        delivered.push(entry.id)
      }
    )
    expect(delivered).toEqual(['tail-511'])
    expect(ranges.mock.calls[0]?.[0]).toBe(512)
  } finally {
    ranges.mockRestore()
  }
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

test('a new epoch subscriber cannot inherit an old live fold', async () => {
  const { vi } = await import('vitest')
  const keeperHost = await import('../../host/host.js')
  const { decodeSavedValue, encodeSavedValue } = await import(
    '../../host/saved-value.js'
  )
  const openHost = keeperHost.createKeeperHost
  let notify: (() => void) | undefined
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      notify = () => options.onSteer?.(sessionId)
      return openHost(options)
    })
  onTestFinished(() => spy.mockRestore())
  const { manager, path } = await fixture()
  const finish = (id: string) =>
    makeEntry(
      sessionId,
      {
        type: 'compaction.finished',
        attemptId: 'one-compaction',
        turnId: null,
        outcome: 'completed',
        message: null
      },
      id,
      2
    ) as JsonValue
  const append = (id: string, entries: JsonValue[]) => {
    const store = DurableSessionStore.open(path)
    try {
      store.appendHistory(id, entries)
    } finally {
      store.close()
    }
  }
  append('old', [finish('old')])
  const firstView = await read(manager)
  if (firstView.epoch === undefined || firstView.through === undefined)
    throw Error('Missing initial sequence position')
  const stopOld = await manager.subscribe(
    {
      sessionId,
      after: { epoch: firstView.epoch, seq: firstView.through }
    },
    () => {}
  )
  onTestFinished(stopOld)
  const db = new DatabaseSync(join(path, 'session.sqlite'))
  try {
    const row = db.prepare('SELECT value FROM history WHERE position = 5').get()
    if (row === undefined) throw Error('Missing old compaction row')
    const old = decodeSavedValue(row['value'] as Uint8Array) as {
      change: unknown
    }
    db.prepare('UPDATE history SET value = ? WHERE position = 5').run(
      encodeSavedValue({
        ...old,
        change: makeEntry(
          sessionId,
          { type: 'notice', message: 'rewritten' },
          'rewrite',
          2
        )
      })
    )
  } finally {
    db.close()
  }
  const nextView = await read(manager)
  if (nextView.epoch === undefined || nextView.through === undefined)
    throw Error('Missing rewritten sequence position')
  expect(nextView.epoch).not.toBe(firstView.epoch)
  expect(nextView.entries.at(-1)?.id).toBe('rewrite')
  const received: PublicEntry[] = []
  const stopNew = await manager.subscribe(
    {
      sessionId,
      after: { epoch: nextView.epoch, seq: nextView.through }
    },
    entry => {
      received.push(entry)
    }
  )
  onTestFinished(stopNew)
  append('new', [
    finish('new'),
    makeEntry(
      sessionId,
      { type: 'notice', message: 'barrier' },
      'barrier',
      3
    ) as JsonValue
  ])
  if (notify === undefined) throw Error('Missing host notification')
  notify()
  await expect.poll(() => received.at(-1)?.id).toBe('barrier')
  const suffix = await read(manager, {
    after: { epoch: nextView.epoch, seq: nextView.through }
  })
  expect(suffix.entries.map(entry => entry.id)).toEqual(['new', 'barrier'])
  expect(received).toEqual(suffix.entries)
})

test('a served listener receives admission before replay and can fail without hanging', async () => {
  const { root, manager } = await fixture()
  const server = await serveSessionManager(manager)
  try {
    const client = await connectSessionManager({ dataDirectory: root })
    const { epoch } = await read(manager)
    const dropped = Promise.withResolvers<SubscriberDrop>()
    if (epoch === undefined) throw Error('No sequence metadata')
    let admitted = false
    const started = client.subscribe(
      {
        sessionId,
        after: { epoch, seq: 0 },
        onDrop: dropped.resolve,
        onPosition(position) {
          admitted = position.epoch === epoch
        }
      },
      () => {
        throw new Error('fixture listener failure')
      }
    )
    expect(await dropped.promise).toMatchObject({ reason: 'listener-failed' })
    const settled = await Promise.race([
      started.then(
        () => true,
        () => true
      ),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 150))
    ])
    expect(settled).toBe(true)
    expect(admitted).toBe(true)
  } finally {
    await server.close()
  }
})

test('typed ID suffix does not use an epoch-invalid sequenced checkpoint', async () => {
  const { decodeSavedValue, encodeSavedValue } = await import(
    '../../host/saved-value.js'
  )
  const { root, manager, path } = await fixture()
  const finish = (id: string) =>
    makeEntry(
      sessionId,
      {
        type: 'compaction.finished',
        attemptId: 'one-compaction',
        turnId: null,
        outcome: 'completed',
        message: null
      },
      id,
      2
    ) as JsonValue
  const anchor = makeEntry(
    sessionId,
    { type: 'notice', message: 'stable' },
    'stable',
    3
  ) as JsonValue
  const append = (id: string, entries: JsonValue[]) => {
    const store = DurableSessionStore.open(path)
    try {
      store.appendHistory(id, entries)
    } finally {
      store.close()
    }
  }
  append('old', [finish('old'), anchor])
  seedReader(path)
  const store = DurableSessionStore.open(path)
  try {
    expect(store.readerCache()?.anchor.id).toBe('stable')
  } finally {
    store.close()
  }
  await manager.close()
  const db = new DatabaseSync(join(path, 'session.sqlite'))
  try {
    const row = db.prepare('SELECT value FROM history WHERE position = 5').get()
    if (row === undefined) throw Error('Missing compaction row')
    const old = decodeSavedValue(row['value'] as Uint8Array) as {
      change: unknown
    }
    db.prepare('UPDATE history SET value = ? WHERE position = 5').run(
      encodeSavedValue({
        ...old,
        change: makeEntry(
          sessionId,
          { type: 'notice', message: 'rewritten' },
          'rewrite',
          2
        )
      })
    )
  } finally {
    db.close()
  }
  append('new', [finish('new')])
  const reopened = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => reopened.close())
  const full = await read(reopened)
  expect(full.entries.some(entry => entry.id === 'new')).toBe(true)
  const suffix = await read(reopened, {
    after: 'stable',
    types: ['compaction.finished']
  })
  expect(suffix.entries.map(entry => entry.id)).toEqual(['new'])

  const unchanged = DurableSessionStore.open(path)
  try {
    expect(unchanged.readerCache()?.epoch).not.toBe(full.epoch)
  } finally {
    unchanged.close()
  }
  seedReader(path)
  const rewritten = DurableSessionStore.open(path)
  try {
    const current = rewritten.readerCache()
    if (current === undefined) throw Error('Missing rewritten checkpoint')
    expect(current.epoch).toBe(full.epoch)
    // Replacement must be possible at the exact same persisted cursor.
    rewritten.saveReaderCache({ ...current, epoch: 'stale' }, true)
    expect(rewritten.readerCache()?.epoch).toBe('stale')
    rewritten.saveReaderCache(current, true)
    expect(rewritten.readerCache()).toEqual(current)
  } finally {
    rewritten.close()
  }
})
