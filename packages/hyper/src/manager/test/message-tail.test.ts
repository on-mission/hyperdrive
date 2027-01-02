import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { deserialize, serialize } from 'node:v8'
import { Worker } from 'node:worker_threads'
import { expect, onTestFinished, test, vi } from 'vitest'
import { stopOpenTool } from '../../conversation/history.js'
import {
  createSharedProjection,
  makeEntry,
  projectionVersion
} from '../../events/projection.js'
import { readerCacheVersion } from '../../events/reader-cache.js'
import { recentPart } from '../../events/recent.js'
import type { PublicEntry, SharedEntry } from '../../events/schema.js'
import {
  entrySequence,
  rowEndSequence,
  sequenceStride
} from '../../events/sequence.js'
import { createSequencedProjection } from '../../events/sequenced-projection.js'
import { deliversEntry } from '../../events/typed-read.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import {
  DerivedFilePending,
  derivedFileName,
  openDerivedFile,
  savedCopyName
} from '../../host/derived-file.js'
import { createSessionFiles } from '../../host/files/session-files.js'
import { activeFromOf, pageRows } from '../../host/files/session-history.js'
import * as keeperHost from '../../host/host.js'
import {
  MessageTailReleases,
  releasePayloadChunk
} from '../../host/message-tail-release.js'
import * as tailSave from '../../host/message-tail-save.js'
import {
  MessageTailStore,
  releaseCoverageSlot,
  UnreadableMessageTail
} from '../../host/message-tail-store.js'
import { decodeSavedValue, encodeSavedValue } from '../../host/saved-value.js'
import { DurableSessionStore } from '../../host/session-store.js'
import {
  type Incarnation,
  type SourceKey,
  sourceKey
} from '../../keeper/record.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { createBackgroundWork } from '../background-work.js'
import { createMessageTail } from '../message-tail.js'

/**
 * The most thread CPU one bounded slice may take. GitHub's Windows and Intel
 * Mac runners are several times slower; a slice that grew with the history
 * would still be far over either bound.
 */
const sliceCpuMs =
  process.platform === 'win32' ||
  (process.platform === 'darwin' && process.arch === 'x64')
    ? 120
    : 35

const item = (id: string, event: object) => makeEntry(sessionId, event, id, 1)
const data = (entries: readonly ReturnType<typeof item>[]): JsonValue[] =>
  JSON.parse(JSON.stringify(entries)) as JsonValue[]
const message = (i: number) =>
  i % 2 === 0
    ? item(`m${i}`, { type: 'message.user', text: 'question', steer: false })
    : item(`m${i}`, { type: 'text.completed', text: 'answer', turnId: 'turn' })

const expectWindow = (
  actual: Awaited<ReturnType<ReturnType<typeof createMessageTail>['read']>>,
  expected: ReturnType<typeof recentPart<SharedEntry>>
): void => {
  if (expected === undefined) {
    expect(actual).toBeUndefined()
    return
  }
  if (actual == null) throw Error('Missing indexed window')
  const { through, entries, ...bounds } = actual
  expect({
    ...bounds,
    entries: entries.map(({ seq: _, ...entry }) => entry)
  }).toEqual(expected)
  expect(Number.isSafeInteger(through)).toBe(true)
  expect(entries.every(({ seq }) => Number.isSafeInteger(seq))).toBe(true)
}

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-message-tail-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const files = createSessionFiles({ sessionsRoot: join(root, 'sessions') })
  const directory = files.root(sessionId)
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const store = DurableSessionStore.create<JsonValue>(directory, definition)
  store.close()
  // What the host reports, so a failed assertion can say why.
  const reports: string[] = []
  const host = keeperHost.createKeeperHost({
    directory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    nodeBinary: process.execPath,
    providers: [],
    report: ({ message }) => reports.push(message)
  })
  const append = (
    id: string,
    entries: readonly JsonValue[],
    target = directory
  ) => {
    const store = DurableSessionStore.open<JsonValue>(target)
    try {
      store.appendHistory(id, entries)
    } finally {
      store.close()
    }
  }
  const reader = (
    assertOpen = () => {},
    report: (message: string) => void = () => {}
  ) => createMessageTail(host, undefined, undefined, assertOpen, report)
  const state = () => {
    try {
      return host.withRecent(sessionId, store =>
        store.messageTailIndex().head()
      )
    } catch (error) {
      if (error instanceof DerivedFilePending) return undefined
      throw error
    }
  }
  const view = () => host.historySnapshot(sessionId)
  const full = () => {
    const snapshot = view()
    const project = createSharedProjection(sessionId)
    return [...host.historyPages(snapshot, { raw: true })].flatMap(entries =>
      project({ ...snapshot, entries }, true)
    )
  }
  return {
    host,
    directory,
    definition,
    files,
    append,
    reader,
    reports,
    state,
    view,
    full
  }
}

test.each([
  { path: 'prepared-index', indexed: true, raw: true },
  { path: 'readRecent', indexed: false, raw: false },
  { path: 'whole-walk', indexed: false, raw: true }
])('slow message pages report the $path path and rows walked', async ({
  path,
  indexed,
  raw
}) => {
  const { directory, append, reader, view } = fixture()
  append('messages', data(Array.from({ length: 12 }, (_, i) => message(i))))
  if (indexed) await reader().read(view(), 2, { raw })
  const root = join(directory, '..', '..')
  const report = vi.fn()
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: [],
    report
  })
  onTestFinished(() => manager.close())
  let clock = 0
  const now = vi.spyOn(performance, 'now').mockImplementation(() => {
    clock += 600
    return clock
  })
  try {
    await manager.read({ sessionId, messages: 2, raw }, () => {})
    expect(
      report.mock.calls
        .map(([note]) => note.message)
        .filter(message => message.startsWith('Slow store work message-page '))
    ).toEqual([
      expect.stringMatching(
        new RegExp(
          `path=${path}${path === 'whole-walk' ? ' reason=no-checkpoint' : ''} rowsWalked=[1-9]\\d* handBacks=\\d+ longestHandBackMs=\\d+\\.\\d openStores=\\d+ external=\\d+ arrayBuffers=\\d+$`
        )
      )
    ])
  } finally {
    now.mockRestore()
  }
})

test('a message page reports awaited delivery at 500 ms of wall time', async () => {
  const { directory, append, reader, view } = fixture()
  append('messages', data(Array.from({ length: 64 }, (_, i) => message(i))))
  await reader().read(view(), 2, {})
  const root = join(directory, '..', '..')
  const report = vi.fn()
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: [],
    report
  })
  onTestFinished(() => manager.close())
  let clock = 0
  const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
  const pageNotes = () =>
    report.mock.calls
      .map(([note]) => note.message)
      .filter(message => message.startsWith('Slow store work message-page '))
  const read = (deliveryMs: number) => {
    let first = true
    return manager.read({ sessionId, messages: 2 }, async () => {
      await Promise.resolve()
      if (first) {
        first = false
        clock += deliveryMs
      }
    })
  }
  try {
    await read(499)
    expect(pageNotes()).toEqual([])
    await read(500)
    expect(pageNotes()).toEqual([
      expect.stringMatching(
        /syncMs=0\.0 .*historyPagesMs=0\.0 wallMs=500\.0 checkpointMs=0\.0 suffixFoldMs=0\.0 windowReplayMs=0\.0 schedulerYieldsMs=0\.0 deliveryMs=500\.0 otherMs=0\.0 path=prepared-index rowsWalked=[1-9]\d* handBacks=0 longestHandBackMs=0\.0 openStores=\d+ external=\d+ arrayBuffers=\d+$/
      )
    ])
  } finally {
    now.mockRestore()
  }
})

test('a stale message page combines the committed prefix and preserves canonical sequence numbers', async () => {
  const { host, directory, append, reader, state, view } = fixture()
  append('old', data(Array.from({ length: 1100 }, (_, i) => message(i))))
  const tail = reader()
  await tail.read(view(), 5, { raw: true })
  const head = state()!
  host.withRecent(sessionId, store =>
    store.messageTailIndex().stage([
      {
        number: head.messages + 1,
        page: head.cursor + 1,
        entry: head.entries + 1,
        id: 'unpublished',
        type: 'message.user'
      }
    ])
  )
  const store = DurableSessionStore.open(directory)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'new-vendor' as SourceKey,
          at: 2,
          frame: { data: 'vendor' }
        }
      ],
      ends: []
    })
  } finally {
    store.close()
  }
  append(
    'new',
    data([
      message(1100),
      message(1101),
      item('new-tail', {
        type: 'notice',
        message: 'new tail'
      })
    ])
  )
  const snapshot = view()
  const project = createSequencedProjection(checkpoint =>
    createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      checkpoint
    )
  )
  const expected = [...host.historyPages(snapshot, { raw: true })].flatMap(
    entries => [...project.iterate({ ...snapshot, entries })]
  )
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  const prepare = vi.spyOn(MessageTailStore.prototype, 'save')
  onTestFinished(() => {
    range.mockRestore()
    prepare.mockRestore()
  })
  for (const direction of [
    {},
    { raw: true },
    { after: 'm1096', raw: true },
    { after: 'm1082' },
    { before: 'm1100', raw: true },
    { before: 'm1095' },
    { types: ['message.user', 'notice'] as const }
  ]) {
    range.mockClear()
    const result = await tail.readPrepared(snapshot, 5, direction)
    const canonical = recentPart(
      expected.filter(entry => deliversEntry(entry, direction)),
      5,
      direction
    )
    expect(canonical).toBeDefined()
    expect(result).toMatchObject(canonical!)
    expect(result?.entries).toEqual(canonical?.entries)
    expect(Number.isSafeInteger(result?.through)).toBe(true)
    expect(range.mock.calls.length).toBeGreaterThan(0)
    expect(range.mock.calls.every(([after]) => after >= 768)).toBe(true)
  }
  expect(
    await tail.readPrepared(snapshot, 5, { before: 'unpublished' })
  ).toBeUndefined()
  expect(prepare).not.toHaveBeenCalled()
})

test.each([
  { kind: 'display', options: {} },
  { kind: 'raw', options: { raw: true } },
  {
    kind: 'typed',
    options: {
      types: [
        'message.user',
        'text.completed',
        'session.state',
        'turn.started',
        'notice'
      ] as const
    }
  }
])('stale $kind pages keep the head fold at its saved position', async ({
  options
}) => {
  const { host, append, reader, view } = fixture()
  append('old', data(Array.from({ length: 64 }, (_, i) => message(i))))
  const tail = reader()
  await tail.read(view(), 1, {})
  append(
    'new-turn',
    data([
      item('new-user', {
        type: 'message.user',
        text: 'question',
        steer: false
      }),
      item('new-start', { type: 'turn.started', turnId: 'new-turn' }),
      item('new-answer', {
        type: 'text.completed',
        text: 'answer',
        turnId: 'new-turn'
      })
    ])
  )

  const readHead = vi.spyOn(MessageTailStore.prototype, 'readHead')
  onTestFinished(() => readHead.mockRestore())
  const check = async (direction: { after?: string }) => {
    const snapshot = view()
    const project = createSequencedProjection(checkpoint =>
      createSharedProjection(
        sessionId,
        undefined,
        undefined,
        undefined,
        checkpoint
      )
    )
    const canonical = [...host.historyPages(snapshot, { raw: true })].flatMap(
      entries => [...project.iterate({ ...snapshot, entries })]
    )
    const input = { ...options, ...direction }
    const expected = recentPart(
      canonical.filter(entry => deliversEntry(entry, input)),
      1,
      input
    )
    expect(expected?.entries.map(entry => entry.type)).toContain(
      'session.state'
    )
    expect(expected?.entries.map(entry => entry.id)).not.toContain('trailing')
    readHead.mockClear()
    expect(await tail.readPrepared(snapshot, 1, input)).toMatchObject(expected!)
    expect(readHead).toHaveBeenCalledTimes(1)
  }

  await check({})
  append(
    'extra',
    data([item('trailing', { type: 'notice', message: 'after the cut' })])
  )
  await check({ after: 'new-user' })
})

test('a stale head beyond the suffix limit is declined without decoding it', async () => {
  const { append, reader, view } = fixture()
  append('old', data(Array.from({ length: 64 }, (_, i) => message(i))))
  const tail = reader()
  await tail.read(view(), 1, {})
  append('gap', data(Array.from({ length: 2050 }, (_, i) => message(i + 64))))

  const head = vi.spyOn(MessageTailStore.prototype, 'readHead')
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  onTestFinished(() => {
    head.mockRestore()
    range.mockRestore()
  })
  await expect(tail.readPrepared(view(), 1, {})).resolves.toBeNull()
  expect(head).not.toHaveBeenCalled()
  expect(range).not.toHaveBeenCalled()
})

test('a caught-up deep before page decodes the historical point instead of the head', async () => {
  const { append, reader, view, host } = fixture()
  append('messages', data(Array.from({ length: 1200 }, (_, i) => message(i))))
  const snapshot = view()
  const tail = reader()
  await tail.read(snapshot, 1, {})
  const project = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  const canonical = [...host.historyPages(snapshot, { raw: true })].flatMap(
    entries => [...project.iterate({ ...snapshot, entries })]
  )
  const direction = { before: 'm698' }
  const head = vi.spyOn(MessageTailStore.prototype, 'readHead')
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  onTestFinished(() => {
    head.mockRestore()
    range.mockRestore()
  })
  expect(await tail.readPrepared(snapshot, 5, direction)).toMatchObject(
    recentPart(canonical, 5, direction)!
  )
  expect(range.mock.calls[0]?.[0]).toBe(512)
  expect(
    range.mock.calls.every(([from, through]) => from >= 512 && through < 750)
  ).toBe(true)
  expect(head).not.toHaveBeenCalled()
})

test('a stale page discards a prefix invalidated during its suffix fold', async () => {
  const { host, append, reader, state, view } = fixture()
  append('old', data(Array.from({ length: 64 }, (_, i) => message(i))))
  const tail = reader()
  await tail.read(view(), 1, {})
  const head = state()!
  append('new', data([message(64)]))

  const pages = host.messageTailPages
  const watch = vi
    .spyOn(host, 'messageTailPages')
    .mockImplementationOnce((...args) => {
      host.withRecent(sessionId, store => {
        const index = store.messageTailIndex()
        index.invalidate()
        index.save(head)
      })
      return pages(...args)
    })
  onTestFinished(() => watch.mockRestore())
  await expect(tail.readPrepared(view(), 1, {})).resolves.toBeNull()
  expect(watch).toHaveBeenCalledTimes(1)
})

const assertNoHistoryReadLock = (directory: string): void => {
  const writer = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    writer.exec('BEGIN EXCLUSIVE; ROLLBACK')
  } finally {
    writer.close()
  }
}

test('history pages reuse one connection and release SQLite locks while suspended', async () => {
  const { append, directory, host, view } = fixture()
  append('messages', data(Array.from({ length: 600 }, (_, i) => message(i))))
  const snapshot = view()
  const open = vi.spyOn(DurableSessionStore, 'open')
  const close = vi.spyOn(DurableSessionStore.prototype, 'close')
  const pages = host.historyPages(snapshot)
  try {
    let pagesRead = 0
    for (;;) {
      const page = pages.next()
      if (page.done) break
      pagesRead++
      assertNoHistoryReadLock(directory)
      await setImmediate()
    }
    expect(pagesRead).toBeGreaterThan(5)
    expect(open).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)

    const cancelled = host.historyPages(snapshot)
    try {
      expect(cancelled.next().done).toBe(false)
      assertNoHistoryReadLock(directory)
    } finally {
      cancelled.return(undefined)
    }
    expect(open).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(2)
  } finally {
    pages.return(undefined)
    close.mockRestore()
    open.mockRestore()
  }
})

test('entry-ID reads use the stable tail checkpoint when the reader cache is cold', async () => {
  const { host, directory, append, reader, view } = fixture()
  append(
    'old',
    data(
      Array.from({ length: 1100 }, (_, i) =>
        i % 2 === 0
          ? message(i)
          : item(`notice-${i}`, {
              type: 'notice',
              message: `notice ${i}`
            })
      )
    )
  )
  const store = DurableSessionStore.open(directory)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'last-vendor' as SourceKey,
          at: 2,
          frame: { data: 'vendor' }
        }
      ],
      ends: []
    })
    expect(store.readerCache()).toBeUndefined()
  } finally {
    store.close()
  }
  await reader().read(view(), 5, { raw: true })
  // Make the published message window a version behind the requested read.
  append('newer', data([item('newer', { type: 'notice', message: 'newer' })]))
  const snapshot = view()
  const projection = createSequencedProjection(checkpoint =>
    createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      checkpoint
    )
  )
  const expected = [...host.historyPages(snapshot, { raw: true })].flatMap(
    entries => [...projection.iterate({ ...snapshot, entries })]
  )
  const original = keeperHost.createKeeperHost
  const from: Array<number | undefined> = []
  const watchHost = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = original(options)
      return {
        ...host,
        historyPages(...args) {
          from.push(args[1]?.after?.entry)
          return host.historyPages(...args)
        }
      }
    })
  onTestFinished(() => watchHost.mockRestore())
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())

  for (const offset of [1, 2, 11]) {
    from.length = 0
    const entries: PublicEntry[] = []
    await manager.read(
      { sessionId, after: expected.at(-offset)!.id, raw: true },
      entry => {
        if (entries.length === 0) assertNoHistoryReadLock(directory)
        entries.push(entry)
      }
    )
    expect(entries).toEqual(expected.slice(expected.length - offset + 1))
    expect(from).toEqual([1024, 1024])
  }

  from.length = 0
  const typed: PublicEntry[] = []
  await manager.read(
    { sessionId, after: expected.at(-11)!.id, types: ['notice'] },
    async entry => {
      if (typed.length === 0) assertNoHistoryReadLock(directory)
      await setImmediate()
      typed.push(entry)
    }
  )
  expect(typed).toEqual(
    expected
      .slice(-10)
      .filter(entry => entry.type === 'notice')
      .map(({ seq: _, ...entry }) => entry)
  )
  expect(from).toEqual([1024, 1024])

  from.length = 0
  const onEntry = vi.fn()
  await expect(
    manager.read({ sessionId, after: 'missing', raw: true }, onEntry)
  ).rejects.toMatchObject({
    kind: 'invalid-request',
    message: 'That event id is not in this session.'
  })
  expect(onEntry).not.toHaveBeenCalled()
  expect(from).toEqual([1024, undefined])
})

test('an exact saved reader anchor seeks beyond the probe cap without a message-tail index', async () => {
  const { append, directory, host, state, view } = fixture()
  const cutoff = 1605
  const rows = Array.from({ length: cutoff + 600 }, (_, i) => message(i))
  append('prefix', data(rows.slice(0, cutoff)))
  const saved = view()
  const project = createSharedProjection(sessionId)
  let anchor: SharedEntry | undefined
  for (const entries of host.historyPages(saved, { raw: true }))
    anchor = project({ ...saved, entries }, true).at(-1) ?? anchor
  expect(anchor?.id).toBe('m1604')
  host.writeReaderCache(sessionId, {
    version: readerCacheVersion,
    sessionId,
    tail: saved.tail,
    anchor: anchor!,
    epoch: saved.epoch,
    projection: project.checkpoint()
  })
  append('suffix', data(rows.slice(cutoff)))
  expect(state()).toBeUndefined()

  const manager = await createTestSessionManager({
    dataDirectory: join(directory, '..', '..'),
    socketRoot: join(directory, '..', '..'),
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyRange')
  onTestFinished(() => range.mockRestore())
  const received: string[] = []
  await manager.read({ sessionId, after: anchor!.id }, entry => {
    if (received.length === 0) {
      const starts = range.mock.calls
        .map(([from], i) => (from === cutoff ? i : -1))
        .filter(i => i >= 0)
      expect(starts).toHaveLength(2)
      expect(range.mock.calls[starts[1]! - 1]?.[1]).toBe(rows.length)
      // The last-match scan finished, but the delivery pass is still near
      // the anchor when the first entry reaches the callback.
      expect(range.mock.calls.at(-1)![1]).toBeLessThan(rows.length)
    }
    received.push(entry.id)
  })
  expect(received).toEqual(rows.slice(cutoff).map(row => row.id))
  expect(range.mock.calls[0]?.[0]).toBe(cutoff)
  expect(range.mock.calls.every(([from]) => from >= cutoff)).toBe(true)
})

test('a later indexed duplicate wins over an exact saved reader anchor', async () => {
  const { append, directory, host, reader, view } = fixture()
  const duplicate = (row: number) =>
    item('duplicate-id', {
      type: 'message.user',
      text: `row ${row}`,
      steer: false
    })
  const rows = Array.from({ length: 4105 }, (_, i) =>
    i === 63 || i === 4096 ? duplicate(i + 1) : message(i)
  )
  append('prefix', data(rows.slice(0, 64)))
  const saved = view()
  const project = createSharedProjection(sessionId)
  let anchor: SharedEntry | undefined
  for (const entries of host.historyPages(saved, { raw: true }))
    anchor = project({ ...saved, entries }, true).at(-1) ?? anchor
  expect(anchor?.id).toBe('duplicate-id')
  host.writeReaderCache(sessionId, {
    version: readerCacheVersion,
    sessionId,
    tail: saved.tail,
    anchor: anchor!,
    epoch: saved.epoch,
    projection: project.checkpoint()
  })
  append('suffix', data(rows.slice(64)))
  await reader().read(view(), 1, {})

  const manager = await createTestSessionManager({
    dataDirectory: join(directory, '..', '..'),
    socketRoot: join(directory, '..', '..'),
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyRange')
  onTestFinished(() => range.mockRestore())

  for (const raw of [false, true]) {
    range.mockClear()
    const received: string[] = []
    await manager.read({ sessionId, after: 'duplicate-id', raw }, entry => {
      received.push(entry.id)
    })
    expect(received).toEqual(rows.slice(4097).map(row => row.id))
    expect(range.mock.calls.map(([from]) => from)).toEqual([4096, 4096])
  }
})

test('an indexed ID seeks past the probe cap without decoding the head', async () => {
  const { append, directory, reader, view } = fixture()
  const rows = Array.from({ length: 1200 }, (_, i) => message(i))
  append('messages', data(rows))
  await reader().read(view(), 1, {})

  const manager = await createTestSessionManager({
    dataDirectory: join(directory, '..', '..'),
    socketRoot: join(directory, '..', '..'),
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  const head = vi.spyOn(MessageTailStore.prototype, 'readHead')
  const syncHead = vi.spyOn(MessageTailStore.prototype, 'head')
  const point = vi.spyOn(MessageTailStore.prototype, 'readSeekCheckpoint')
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyRange')
  onTestFinished(() => {
    head.mockRestore()
    syncHead.mockRestore()
    point.mockRestore()
    range.mockRestore()
  })
  const received: string[] = []
  await manager.read({ sessionId, after: 'm698' }, entry => {
    received.push(entry.id)
  })
  expect(received).toEqual(rows.slice(699).map(row => row.id))
  expect(range.mock.calls[0]?.[0]).toBe(512)
  expect(range.mock.calls.every(([from]) => from >= 512)).toBe(true)
  expect(point.mock.calls.map(([cursor]) => cursor)).toEqual([512])
  expect(head).not.toHaveBeenCalled()
  expect(syncHead).not.toHaveBeenCalled()

  const snapshot = view()
  const db = new DatabaseSync(join(directory, derivedFileName))
  try {
    db.exec(
      "UPDATE message_tail_seek_metadata SET epoch = 'other' WHERE key = 512"
    )
    point.mockClear()
    await expect(
      reader().seekCheckpoint(snapshot, 'm698')
    ).resolves.toBeUndefined()
    expect(point).not.toHaveBeenCalled()

    db.exec('DROP TABLE message_tail_seek_metadata')
    await expect(
      reader().seekCheckpoint(snapshot, 'm698')
    ).resolves.toMatchObject({
      indexed: true,
      point: { cursor: 512 }
    })
    expect(point.mock.calls.map(([cursor]) => cursor)).toEqual([512])
    expect(head).not.toHaveBeenCalled()
    expect(syncHead).not.toHaveBeenCalled()
  } finally {
    db.close()
  }
})

test.each([
  false,
  true
])('a warm ID seek resumes after the last duplicate (raw: %s)', async raw => {
  const { directory, append, reader, view } = fixture()
  const rows = Array.from({ length: 1200 }, (_, index) => {
    const row = index + 1
    if (row === 1041 || row === 1131)
      return item('duplicate-id', { type: 'notice', message: `row ${row}` })
    return item(`row-${row}`, { type: 'notice', message: `row ${row}` })
  })
  append('notices', data(rows))
  await reader().read(view(), 1, { raw })

  const manager = await createTestSessionManager({
    dataDirectory: join(directory, '..', '..'),
    socketRoot: join(directory, '..', '..'),
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())

  const range = vi.spyOn(DurableSessionStore.prototype, 'historyRange')
  onTestFinished(() => range.mockRestore())
  const received: string[] = []
  await manager.read({ sessionId, after: 'duplicate-id', raw }, entry => {
    received.push(entry.id)
  })
  expect(received).toEqual(rows.slice(1131).map(row => row.id))
  expect(range.mock.calls.length).toBeGreaterThan(0)
  expect(range.mock.calls.every(([after]) => after >= 1024)).toBe(true)
})

test('lazy preparation yields, persists progress, and restarts from the last committed page', async () => {
  const { host, directory, append, reader, state, view, full } = fixture()
  append('legacy', data(Array.from({ length: 600 }, (_, i) => message(i))))
  const legacy = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    legacy.exec(`
      DROP TABLE message_tail_head; DROP TABLE message_tail_open;
      DROP TABLE message_tail_checkpoint; DROP TABLE message_tail_message;
      PRAGMA user_version = 11;
    `)
  } finally {
    legacy.close()
  }
  DurableSessionStore.open(directory, { migrate: true }).close()
  expect(state()).toBeUndefined()
  let yielded = false
  const seen = setImmediate().then(() => {
    yielded = true
  })
  let interrupted = false
  const originalSave = MessageTailStore.prototype.save
  const save = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      const result = originalSave.apply(this, args)
      if (args[0].cursor === pageRows) interrupted = true
      return result
    })
  try {
    const first = reader(() => {
      if (interrupted) throw new Error('host closed')
    }).read(view(), 5, {})
    await expect(first).rejects.toThrow('host closed')
  } finally {
    save.mockRestore()
  }
  await seen
  expect(yielded).toBe(true)
  expect(state()?.cursor).toBe(pageRows)

  const expected = recentPart(full(), 5, {})
  const walk = vi.spyOn(host, 'messageTailPages')
  const resumed = reader()
  try {
    expectWindow(await resumed.read(view(), 5, {}), expected)
    expect(walk.mock.calls[0]?.[1]).toBe(pageRows)
    const saved = state()?.cursor ?? 0
    expect(saved).toBeGreaterThan(pageRows)
    walk.mockClear()
    expectWindow(await resumed.read(view(), 5, {}), expected)
    expect(walk.mock.calls).toHaveLength(1)
    expect(walk.mock.calls[0]?.[1]).toBeGreaterThan(0)

    append('next', data([message(600)]))
    const current = view()
    resumed.committed(sessionId)
    await expect
      .poll(() =>
        host.withRecent(
          sessionId,
          store => store.messageTailIndex().open(current.version)?.messages
        )
      )
      .toBe(601)
  } finally {
    walk.mockRestore()
  }
})

test('checkpoint preparation coalesces commits, pauses for active history work, and batches publishes', async () => {
  const { append, files, host, reader, state, view } = fixture()
  const other = 'other-session' as SessionId
  const second = DurableSessionStore.create(
    files.root(other),
    fixtureDefinition(other, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    second.appendHistory(
      'other',
      data([
        makeEntry(
          other,
          { type: 'message.user', text: 'other', steer: false },
          'm-other',
          1
        )
      ])
    )
  } finally {
    second.close()
  }
  append('old', data(Array.from({ length: 1000 }, (_, i) => message(i))))
  const tail = reader()
  const snapshot = vi.spyOn(host, 'historySnapshot')
  const save = MessageTailStore.prototype.save
  const checkpoints: number[] = []
  const first = Promise.withResolvers<void>()
  let releaseDuringBuild: (() => void) | undefined
  const publish = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      const result = save.apply(this, args)
      if (args[0].checkpoint.state.record.sessionId !== sessionId) return result
      checkpoints.push(args[0].cursor)
      if (args[0].cursor === pageRows && releaseDuringBuild === undefined) {
        releaseDuringBuild = tail.foreground(sessionId)
        first.resolve()
      }
      return result
    })
  onTestFinished(() => {
    snapshot.mockRestore()
    publish.mockRestore()
  })

  const releaseRead = tail.foreground(sessionId)
  const releaseCommit = tail.foreground(sessionId)
  tail.firstUse(sessionId)
  tail.committed(sessionId)
  tail.committed(sessionId)
  expect(snapshot).not.toHaveBeenCalled()
  releaseRead()
  await setImmediate()
  expect(snapshot).not.toHaveBeenCalled()
  expect(state()).toBeUndefined()

  releaseCommit()
  await first.promise
  await setImmediate()
  expect(checkpoints).toEqual([0, pageRows])
  const otherView = host.historySnapshot(other)
  tail.firstUse(other)
  try {
    await expect
      .poll(() =>
        host.withRecent(
          other,
          store => store.messageTailIndex().open(otherView.version)?.messages
        )
      )
      .toBe(1)
    expect(checkpoints).toEqual([0, pageRows])
  } finally {
    releaseDuringBuild?.()
  }
  const current = view()
  await expect
    .poll(() =>
      host.withRecent(
        sessionId,
        store => store.messageTailIndex().open(current.version)?.cursor
      )
    )
    .toBe(1000)
  expect(checkpoints).toEqual([0, pageRows, 256, 512, 768, 960])
  expect(current.historyRevision - state()!.cursor).toBeLessThanOrEqual(512)
})

test('sub-point commits coalesce until the session goes idle', async () => {
  const { append, host, reader, view } = fixture()
  append('seed', data(Array.from({ length: 64 }, (_, i) => message(i))))
  const tail = reader()
  await tail.read(view(), 1, {})
  const save = vi.spyOn(MessageTailStore.prototype, 'saveOpen')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    for (let i = 0; i < 4; i++) {
      append(`append-${i}`, data([message(64 + i)]))
      tail.committed(sessionId)
      await setImmediate()
      await vi.advanceTimersByTimeAsync(100)
      expect(save).not.toHaveBeenCalled()
    }
    await vi.advanceTimersByTimeAsync(200)
    vi.useRealTimers()
    const current = view()
    await expect
      .poll(() =>
        host.withRecent(
          sessionId,
          store => store.messageTailIndex().open(current.version)?.messages
        )
      )
      .toBe(68)
    expect(save).toHaveBeenCalledTimes(1)
  } finally {
    await tail.close()
    save.mockRestore()
    vi.useRealTimers()
  }
})

test.each([
  false,
  true
])('a quiet deadline expiring mid-fold cannot publish a partial tail (held: %s)', async held => {
  const { append, host, reader, view } = fixture()
  const prefix = Array.from({ length: 64 }, (_, i) => message(i))
  if (held)
    prefix.push(
      item('turn-start', { type: 'turn.started', turnId: 'turn' }),
      item('request', {
        type: 'approval.requested',
        turnId: 'turn',
        approvalId: 'hold',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
        ]
      }),
      item('turn-end', {
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'completed'
      })
    )
  append('prefix', data(prefix))
  const tail = reader()
  await tail.read(view(), 1, {})

  append(
    'next',
    data(
      Array.from({ length: 665 - prefix.length }, (_, offset) => {
        const i = prefix.length + offset
        return held && i === 640
          ? item('release', {
              type: 'approval.resolved',
              turnId: 'turn',
              approvalId: 'hold',
              outcome: 'withdrawn'
            })
          : message(i)
      })
    )
  )
  const captured = view()
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const readHead = MessageTailStore.prototype.readHead
  const load = vi
    .spyOn(MessageTailStore.prototype, 'readHead')
    .mockImplementationOnce(async function (this: MessageTailStore, ...args) {
      const head = await readHead.apply(this, args)
      append('during head load', data([message(665)]))
      tail.committed(sessionId)
      return head
    })
  const pages = host.messageTailPages
  const walk = vi
    .spyOn(host, 'messageTailPages')
    .mockImplementation((...args) => {
      const rows = pages(...args)
      if (args[0].version === captured.version && args[2] === 640) now += 251
      return rows
    })
  const save = vi.spyOn(MessageTailStore.prototype, 'saveOpen')
  try {
    tail.firstUse(sessionId)
    await expect
      .poll(
        () => {
          const current = view()
          return host.withRecent(
            sessionId,
            store => store.messageTailIndex().open(current.version)?.cursor
          )
        },
        { timeout: 10_000 }
      )
      .toBe(666)
    expect(
      walk.mock.calls.some(
        ([snapshot, , through]) =>
          snapshot.version === captured.version && through === 640
      )
    ).toBe(true)
    expect(
      save.mock.calls.filter(([version]) => version === captured.version)
    ).toEqual([])
    const result = await tail.readPrepared(view(), 1, {})
    expect(result?.entries.map(entry => entry.id)).toContain('m665')
  } finally {
    await tail.close()
    clock.mockRestore()
    load.mockRestore()
    walk.mockRestore()
    save.mockRestore()
  }
})

test('a checkpoint is saved only after its root and incarnation raw layouts', async () => {
  const { append, definition, directory, files, reader, state, view } =
    fixture()
  append('seed', data(Array.from({ length: 64 }, (_, i) => message(i))))
  await reader().read(view(), 1, {})
  const head = state()!
  const archived = 'archived-slots' as Incarnation
  const source = files.incarnation(sessionId, archived)
  DurableSessionStore.create(source, {
    ...definition,
    incarnation: archived
  }).close()
  const file = join(source, 'session.sqlite')
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  const sibling = new DatabaseSync(file)
  const derived = openDerivedFile(directory, 1_000)!
  try {
    const index = new MessageTailStore(db, undefined, derived.db)
    index.invalidate()
    const keys = encodeSavedValue(['legacy-key'])
    const layouts = [
      { position: 10, keys },
      { file, position: 10, keys }
    ]
    const layout = (store: DatabaseSync) =>
      store
        .prepare('SELECT keys FROM history_raw_slots WHERE position = 10')
        .get()
    sibling.exec(`CREATE TRIGGER refuse_layout BEFORE INSERT ON history_raw_slots
      BEGIN SELECT RAISE(ABORT, 'refused layout'); END;`)
    expect(() => index.save(head, [], undefined, layouts)).toThrow(
      'refused layout'
    )
    expect(layout(db)).toBeUndefined()
    expect(index.hasHead()).toBe(false)
    sibling.exec('DROP TRIGGER refuse_layout')
    index.save(head, [], undefined, layouts)
    expect(layout(db)?.['keys']).toEqual(new Uint8Array(keys))
    expect(layout(sibling)?.['keys']).toEqual(new Uint8Array(keys))
    expect(index.hasHead()).toBe(true)
  } finally {
    derived.close()
    sibling.close()
    db.close()
  }
})

const slotPrefix = { 0: 'message_tail_', 1: 'message_tail_next_' }
const slotTables = [
  'message',
  'checkpoint',
  'payload',
  'payload_ref',
  'seek_metadata',
  'open',
  'head'
]
/** Leaves the index as an older Hyper did, in the session's own store. */
const moveToMain = (directory: string, slot: 0 | 1) => {
  const path = join(directory, derivedFileName)
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  db.prepare('ATTACH ? AS derived').run(path)
  const active = db
    .prepare(
      "SELECT 1 FROM derived.sqlite_master WHERE name = 'message_tail_slot'"
    )
    .get()
    ? db.prepare('SELECT active FROM derived.message_tail_slot').get()?.[
        'active'
      ]
    : 0
  const from = slotPrefix[active === 1 ? 1 : 0]
  const to = slotPrefix[slot]
  for (const table of slotTables) {
    const schemas = db
      .prepare(
        'SELECT name, sql FROM derived.sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type DESC'
      )
      .all(from + table)
    if (schemas.length === 0) continue
    for (const { name, sql } of schemas) {
      const target = String(name).replace(from, to)
      const known = db
        .prepare('SELECT 1 FROM main.sqlite_master WHERE name = ?')
        .get(target)
      if (known === undefined) db.exec(String(sql).replaceAll(from, to))
    }
    db.exec(
      `INSERT INTO main.${to}${table} SELECT * FROM derived.${from}${table}`
    )
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.message_tail_slot (
      id INTEGER PRIMARY KEY, active INTEGER NOT NULL, retired INTEGER
    );
    INSERT OR REPLACE INTO main.message_tail_slot VALUES (1, ${slot}, NULL);
    DETACH derived
  `)
  db.close()
  rmSync(path)
}
const clearMain = (directory: string) => {
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  db.exec('DELETE FROM message_tail_head; DELETE FROM message_tail_next_head')
  db.close()
}
const restart = (directory: string) => {
  const db = new DatabaseSync(join(directory, derivedFileName))
  db.exec("UPDATE derived_mark SET boot = 'another'")
  db.close()
}

test('a tail from another boot is built again', async () => {
  const { append, directory, reader, state, view } = fixture()
  append('seed', data(Array.from({ length: 80 }, (_, i) => message(i))))
  const expected = await reader().read(view(), 5, {})
  expect(state()).toBeDefined()
  restart(directory)
  expect(state()).toBeUndefined()
  await expect(reader().read(view(), 5, {})).resolves.toEqual(expected)
  expect(state()).toBeDefined()
})

test('after a restart only the rows since the saved copy are folded', async () => {
  const { append, directory, host, reader, state, view } = fixture()
  append('seed', data(Array.from({ length: 1_100 }, (_, i) => message(i))))
  const tail = reader()
  tail.committed(sessionId)
  await expect
    .poll(() => existsSync(join(directory, savedCopyName)), { timeout: 10_000 })
    .toBe(true)
  await tail.close()
  const saved = state()!
  expect(saved.cursor).toBeGreaterThan(1_024)

  append(
    'later',
    data(Array.from({ length: 70 }, (_, i) => message(2_000 + i)))
  )
  restart(directory)
  expect(state()).toBeUndefined()
  await host.prepareIndex(sessionId)
  expect(state()).toEqual(saved)
  const pages = vi.spyOn(host, 'messageTailPages')
  const page = await reader().read(view(), 5, {})
  expect(pages.mock.calls.every(([, after]) => Number(after) >= 1_000)).toBe(
    true
  )
  expect(state()!.cursor).toBeGreaterThan(saved.cursor)

  // The same page from an index built from nothing.
  for (const name of [derivedFileName, savedCopyName])
    rmSync(join(directory, name))
  expect(state()).toBeUndefined()
  await expect(reader().read(view(), 5, {})).resolves.toEqual(page)
})

test('a page read brings an index that is far behind up to date', async () => {
  const { append, directory, reader, state, view } = fixture()
  append('seed', data(Array.from({ length: 80 }, (_, i) => message(i))))
  await reader().read(view(), 5, {})
  moveToMain(directory, 0)
  append(
    'later',
    data(Array.from({ length: 600 }, (_, i) => message(2_000 + i)))
  )
  const tail = reader()
  const page = await tail.readPrepared(view(), 5, {})
  expect(page).not.toBeNull()
  await expect
    .poll(() => state()?.cursor ?? 0, { timeout: 10_000 })
    .toBeGreaterThan(600)
  await tail.close()
})

test.each([
  0, 1
] as const)('the tables of an older Hyper in slot %i answer until they are copied', async slot => {
  const { append, directory, host, reader, state, view } = fixture()
  append('seed', data(Array.from({ length: 1_100 }, (_, i) => message(i))))
  const page = await reader().read(view(), 5, {})
  const head = state()!
  moveToMain(directory, slot)
  expect(state()).toBeUndefined()

  const snapshot = view()
  await expect(reader().readPrepared(snapshot, 5, {})).resolves.toEqual(page)
  expect(state()).toBeUndefined()

  // Every batch is its own use of the store, as when a read parks the copy.
  let batches = 1
  while (
    host.withRecent(sessionId, store => store.messageTailIndex().copyFromMain())
  ) {
    batches++
    expect(state()).toBeUndefined()
  }
  expect(batches).toBeGreaterThan(1)
  expect(state()).toEqual(head)
  await expect(reader().readPrepared(snapshot, 5, {})).resolves.toEqual(page)
})

test('a build starts from the tables of an older Hyper', async () => {
  const { append, directory, host, reader, state, view } = fixture()
  append('seed', data(Array.from({ length: 1_100 }, (_, i) => message(i))))
  await reader().read(view(), 5, {})
  const head = state()!
  moveToMain(directory, 1)
  // A partial copy from before a crash is cleared first.
  host.withRecent(sessionId, store => store.messageTailIndex().copyFromMain())
  append(
    'later',
    data(Array.from({ length: 70 }, (_, i) => message(2_000 + i)))
  )
  const pages = vi.spyOn(host, 'messageTailPages')
  const page = await reader().read(view(), 5, {})
  expect(pages.mock.calls.every(([, after]) => Number(after) >= 1_000)).toBe(
    true
  )
  expect(state()!.cursor).toBeGreaterThan(head.cursor)
  clearMain(directory)
  rmSync(join(directory, derivedFileName))
  await expect(reader().read(view(), 5, {})).resolves.toEqual(page)
})

test('a page read waits only a moment for the saved copy', async () => {
  const { append, directory, host, reader, view } = fixture()
  append('seed', data(Array.from({ length: 1_100 }, (_, i) => message(i))))
  const tail = reader()
  const page = await tail.read(view(), 5, {})
  tail.committed(sessionId)
  await expect
    .poll(() => existsSync(join(directory, savedCopyName)), { timeout: 10_000 })
    .toBe(true)
  await tail.close()

  // Ready in time: the first read already uses the copy.
  restart(directory)
  await expect(reader().readPrepared(view(), 5, {})).resolves.toEqual(page)

  // A slow disk: the read goes on without it, and the next does not wait.
  restart(directory)
  const disk = Promise.withResolvers<void>()
  const real = host.prepareIndex
  const slow = vi
    .spyOn(host, 'prepareIndex')
    .mockImplementation(id => disk.promise.then(() => real(id)))
  const next = reader()
  await expect(next.readPrepared(view(), 5, {})).resolves.toBeNull()
  await expect(next.readPrepared(view(), 5, {})).resolves.toBeNull()
  expect(slow).toHaveBeenCalledTimes(1)
  disk.resolve()
  await next.close()
  slow.mockRestore()
  await expect(reader().readPrepared(view(), 5, {})).resolves.toEqual(page)
})

test('no read starts on the file of a session that is being deleted', async () => {
  const { append, directory, host, reader, view } = fixture()
  append('seed', data(Array.from({ length: 80 }, (_, i) => message(i))))
  await reader().read(view(), 5, {})
  restart(directory)
  const disk = Promise.withResolvers<void>()
  const real = host.prepareIndex
  const prepare = vi
    .spyOn(host, 'prepareIndex')
    .mockImplementation(id => disk.promise.then(() => real(id)))
  onTestFinished(() => prepare.mockRestore())
  const tail = reader()
  const snapshot = view()
  const early = tail.readPrepared(snapshot, 5, {})
  expect(prepare).toHaveBeenCalledTimes(1)

  const removing = Promise.withResolvers<void>()
  const taken = Promise.withResolvers<void>()
  let started = false
  const deletion = tail.withoutBuild(sessionId, async () => {
    started = true
    taken.resolve()
    await removing.promise
  })
  await setImmediate()
  // Work on the file that was there first is waited for.
  expect(started).toBe(false)
  disk.resolve()
  await taken.promise
  await early

  // A damaged file would otherwise be checked by the next first read.
  tail.forget(sessionId)
  restart(directory)
  await expect(tail.readPrepared(snapshot, 5, {})).resolves.toBeNull()
  expect(prepare).toHaveBeenCalledTimes(1)
  removing.resolve()
  await deletion
  await tail.readPrepared(snapshot, 5, {})
  expect(prepare).toHaveBeenCalledTimes(2)
  await tail.close()
})

test.each([
  'prepared',
  'copied'
] as const)("typed coverage of one session goes on while another's file is being %s", async work => {
  const { append, cover, files, host, tail } = typedFixture()
  const other = 'slow-disk' as SessionId
  DurableSessionStore.create<JsonValue>(
    files.root(other),
    fixtureDefinition(other, incarnation, {}, { hash: '', tools: [] })
  ).close()
  append(
    'slow',
    data([makeEntry(other, { type: 'notice', message: 'slow' }, 'slow', 1)]),
    files.root(other)
  )
  append('seed', data(Array.from({ length: 80 }, (_, i) => message(i))))
  const disk = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  const wait = (id: SessionId) => {
    if (id !== other) return undefined
    reached.resolve()
    return disk.promise
  }
  const spy =
    work === 'prepared'
      ? vi.spyOn(host, 'prepareIndex').mockImplementation(wait)
      : vi.spyOn(host, 'saveIndexCopy').mockImplementation(async id => wait(id))
  onTestFinished(() => spy.mockRestore())
  const cursor = () =>
    host.withRecent(other, store => store.messageTailIndex().head()?.cursor)
  tail.committed(other)
  await reached.promise
  await cover()
  if (work === 'prepared') expect(cursor()).toBeUndefined()
  disk.resolve()
  // The held session goes on by itself: its index is built, with no
  // messages to count in this session.
  await expect
    .poll(() =>
      host.withRecent(other, store => store.messageTailIndex().seekMetadata(0))
    )
    .toMatchObject({ complete: true, cursor: 0 })
})

test('a typed read never opens the derived file', async () => {
  const { append, directory, host, reader, view } = fixture()
  append('seed', data(Array.from({ length: 80 }, (_, i) => message(i))))
  const tail = reader()
  const snapshot = view()
  const read = () =>
    tail.readEntries(snapshot, 5, ['message.user'], undefined, false)
  tail.requestReleases(snapshot)
  await expect.poll(read, { timeout: 10_000 }).toBeDefined()
  await tail.close()
  rmSync(join(directory, derivedFileName), { force: true })
  // Holds back the background job, which does make the file.
  const job = Promise.withResolvers<void>()
  const prepare = vi
    .spyOn(host, 'prepareIndex')
    .mockImplementation(() => job.promise)
  const typed = reader()
  await expect(
    typed.readEntries(snapshot, 5, ['message.user'], undefined, false)
  ).resolves.toBeDefined()
  expect(existsSync(join(directory, derivedFileName))).toBe(false)
  job.resolve()
  await typed.close()
  prepare.mockRestore()
})

test('a copy cut off by SIGKILL never changes what is read', async () => {
  const { append, directory, host, reader, reports, state, view } = fixture()
  append('seed', data(Array.from({ length: 1_100 }, (_, i) => message(i))))
  const page = await reader().read(view(), 5, {})
  const head = state()!
  const script = fileURLToPath(
    new URL('./saved-copy-kill.fixture.ts', import.meta.url)
  )
  let cutOff = 0
  for (let round = 0; round < 20 && cutOff < 3; round++) {
    const child = fork(script, [directory], { execArgv: [] })
    const exited = once(child, 'exit')
    try {
      await once(child, 'message')
      await sleep(round * 3)
    } finally {
      child.kill('SIGKILL')
      await exited
    }
    if (existsSync(join(directory, `${savedCopyName}.tmp`))) cutOff++
    restart(directory)
    await host.prepareIndex(sessionId)
    // On failure, the reports name why the saved copy was not used.
    expect(state(), reports.join('\n')).toEqual(head)
    await expect(reader().read(view(), 5, {})).resolves.toEqual(page)
  }
  expect(cutOff).toBeGreaterThan(0)
}, 120_000)

test('a suspended repair retries checkpoint work with backoff', async () => {
  const { append, host, reader, state } = fixture()
  append('old', data(Array.from({ length: 80 }, (_, i) => message(i))))
  const tail = reader()
  const original = host.guardHistoryEpoch
  const started = Promise.withResolvers<void>()
  let suspended = true
  let attempts = 0
  const guard = vi
    .spyOn(host, 'guardHistoryEpoch')
    .mockImplementation((...args) => {
      const epoch = original(...args)
      attempts++
      started.resolve()
      return { ...epoch, check: () => !suspended && epoch.check() }
    })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    tail.firstUse(sessionId)
    await started.promise
    for (let i = 0; i < 12; i++) await setImmediate()
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(49)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await setImmediate()
    await setImmediate()
    expect(attempts).toBe(2)
    await vi.advanceTimersByTimeAsync(99)
    expect(attempts).toBe(2)
    suspended = false
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    // The build then runs on real time, paced, and a loaded machine can take
    // well over the default second to finish it.
    await expect.poll(() => state()?.cursor, { timeout: 10_000 }).toBe(pageRows)
    expect(attempts).toBe(3)
  } finally {
    await tail.close()
    guard.mockRestore()
    vi.useRealTimers()
  }
})

test('checkpoint preparation discards an encoded point when the history epoch changes', async () => {
  const { append, directory, reader, state, view } = fixture()
  append('old', data(Array.from({ length: 80 }, (_, i) => message(i))))
  const before = view()
  const post = Worker.prototype.postMessage
  let changed = false
  const encoding = vi
    .spyOn(Worker.prototype, 'postMessage')
    .mockImplementation(function (this: Worker, value, transfer) {
      if (value === null && !changed) {
        changed = true
        const db = new DatabaseSync(join(directory, 'session.sqlite'))
        try {
          db.exec(
            "UPDATE history_generation SET rewrite = 'changed-during-encoding'"
          )
        } finally {
          db.close()
        }
      }
      post.call(this, value, transfer)
    })
  const save = MessageTailStore.prototype.save
  const epochs: Array<string | undefined> = []
  const publish = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      if (args[0].cursor > 0) epochs.push(args[0].epoch)
      return save.apply(this, args)
    })
  const tail = reader()
  try {
    tail.firstUse(sessionId)
    await expect.poll(() => state()?.cursor).toBe(pageRows)
    const after = view()
    expect(after.epoch).not.toBe(before.epoch)
    expect(epochs).toEqual([after.epoch])
  } finally {
    await tail.close()
    encoding.mockRestore()
    publish.mockRestore()
  }
})

test('closing the tail cancels and awaits an active checkpoint worker', async () => {
  const { append, reader, view } = fixture()
  append(
    'messages',
    data(Array.from({ length: pageRows }, (_, index) => message(index)))
  )
  const encoding = Promise.withResolvers<void>()
  const original = Worker.prototype.postMessage
  const blocked = vi
    .spyOn(Worker.prototype, 'postMessage')
    .mockImplementation(function (this: Worker, value, transfer) {
      if (value === null) {
        encoding.resolve()
        return
      }
      original.call(this, value, transfer)
    })
  const terminated = vi.spyOn(Worker.prototype, 'terminate')
  const tail = reader()
  try {
    const read = expect(tail.read(view(), 2, {})).rejects.toThrow()
    await encoding.promise
    await tail.close()
    await read
    expect(terminated).toHaveBeenCalledTimes(1)
  } finally {
    blocked.mockRestore()
    terminated.mockRestore()
    await tail.close()
  }
})

test('a large checkpoint publishes staged chunks and restores open tool output', async () => {
  const { append, reader, view, state, directory } = fixture()
  const text = 'output'.repeat(100_000)
  const count = pageRows * 5
  append(
    'staged-checkpoint',
    data([
      item('open-tool', {
        type: 'tool.started',
        toolCallId: 'tool',
        turnId: 'turn',
        name: 'Shell',
        kind: 'command',
        input: 'example'
      }),
      item('tool-output', {
        type: 'tool.output',
        toolCallId: 'tool',
        turnId: 'turn',
        text
      }),
      ...Array.from({ length: count }, (_, index) => message(index))
    ])
  )
  const snapshot = view()
  const tail = reader()
  const post = Worker.prototype.postMessage
  const encoding = Promise.withResolvers<void>()
  let batches = 0
  let done: (() => void) | undefined
  const worker = vi
    .spyOn(Worker.prototype, 'postMessage')
    .mockImplementation(function (this: Worker, value, transfer) {
      post.call(this, value, transfer)
      if (++batches === 1) {
        done = tail.foreground(sessionId)
        encoding.resolve()
      }
    })
  const pending = tail.read(snapshot, 2, {})
  try {
    await encoding.promise
    await setImmediate()
    expect(batches).toBe(1)
    expect(state()?.cursor).toBe(0)
  } finally {
    done?.()
    worker.mockRestore()
  }
  const part = await pending
  expect(part?.entries.at(-1)?.id).toBe(`m${count - 1}`)
  const output = [...state()!.checkpoint.projection.tools.values()][0]?.output
  expect(output?.length).toBe(1)
  expect(output?.[0] === text).toBe(true)
  const db = new DatabaseSync(join(directory, derivedFileName), {
    readOnly: true
  })
  try {
    const chunks = db
      .prepare(
        'SELECT count(*) AS count, max(length(bytes)) AS largest FROM message_tail_payload'
      )
      .get()
    expect(Number(chunks?.['count'])).toBeGreaterThan(1)
    expect(Number(chunks?.['largest'])).toBeLessThanOrEqual(128 * 1024)
  } finally {
    db.close()
  }
  const original = MessageTailStore.prototype.readCheckpointBefore
  let appended = false
  const concurrentWrite = vi
    .spyOn(MessageTailStore.prototype, 'readCheckpointBefore')
    .mockImplementation(function (this: MessageTailStore, number, check, turn) {
      const reading = original.call(this, number, check, turn)
      if (!appended) {
        appended = true
        append('during-checkpoint-read', data([message(count)]))
      }
      return reading
    })
  try {
    expect(await reader().readPrepared(snapshot, 2, {})).toEqual(part)
    expect(appended).toBe(true)
  } finally {
    concurrentWrite.mockRestore()
  }
})

test('a transient typed failure retries on demand and ordinary freshness can publish', async () => {
  const { append, reader, state, view } = fixture()
  append('rows', data(Array.from({ length: 128 }, (_, i) => message(i))))
  const tail = reader()
  const snapshot = view()
  const save = MessageTailStore.prototype.save
  const failed = Promise.withResolvers<void>()
  let attempts = 0
  const writes = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      if (
        this.slot === releaseCoverageSlot &&
        args[0].cursor === 0 &&
        ++attempts === 1
      ) {
        tail.firstUse(sessionId)
        failed.resolve()
        throw new Error('transient typed checkpoint failure')
      }
      return save.apply(this, args)
    })
  try {
    tail.requestReleases(snapshot)
    await failed.promise
    await expect.poll(() => state()?.cursor).toBe(128)
    expect(attempts).toBe(1)
    await expect
      .poll(async () => {
        const result = await tail.readEntries(
          snapshot,
          1,
          ['message.user'],
          undefined,
          false
        )
        if (result === undefined) tail.requestReleases(snapshot)
        return result
      })
      .toMatchObject({ entries: [{ id: 'm126' }] })
    expect(attempts).toBe(2)
  } finally {
    writes.mockRestore()
    await tail.close()
  }
})

test('typed failures back off to one minute and a changed head retries immediately', async () => {
  const { append, reader, view } = fixture()
  append('initial', data([message(0)]))
  const tail = reader()
  const snapshot = view()
  const original = MessageTailStore.prototype.save
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  let attempts = 0
  let attempted = Promise.withResolvers<void>()
  const failing = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      if (this.slot !== releaseCoverageSlot) return original.apply(this, args)
      attempts++
      attempted.resolve()
      throw new Error('typed coverage failed')
    })
  const request = async (current: ReturnType<typeof view>) => {
    attempted = Promise.withResolvers<void>()
    tail.requestReleases(current)
    await attempted.promise
    await setImmediate()
  }
  try {
    await request(snapshot)
    for (const delay of [
      50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600, 51200, 60000
    ]) {
      const before = attempts
      now += delay - 1
      tail.requestReleases(snapshot)
      await setImmediate()
      expect(attempts).toBe(before)
      now++
      await request(snapshot)
    }
    append('new-head', data([message(1)]))
    await request(view())
    expect(attempts).toBe(14)
  } finally {
    failing.mockRestore()
    clock.mockRestore()
    await tail.close()
  }
})

test('root idle sweep parks and deletes legacy orphans in small yielded batches', async () => {
  const { append, directory, reader, view, host } = fixture()
  append('rows', data(Array.from({ length: 64 }, (_, i) => message(i))))
  const tail = reader()
  const snapshot = view()
  await tail.read(snapshot, 1, {})
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  const orphanCount = () =>
    Number(
      db
        .prepare(
          "SELECT count(*) AS total FROM message_tail_payload WHERE payload = 'abandoned'"
        )
        .get()?.['total']
    )
  const point = host.withRecent(sessionId, store =>
    store.messageTailIndex().head()
  )!
  host.withRecent(sessionId, root => {
    // The tables an older Hyper left in the root store.
    const staged = root.messageTailIndex().inMain().other()
    staged.ensure()
    staged.releases().ensure()
    staged.save(point, [], undefined, [], {
      epoch: snapshot.epoch,
      through: rowEndSequence(point.cursor)!,
      entries: []
    })
    staged.stage(
      Array.from({ length: 384 }, (_, i) => ({
        number: i + 1,
        id: `abandoned-${i}`,
        type: 'message.user',
        page: 64,
        entry: i + 1
      }))
    )
  })
  db.exec('BEGIN')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_tail_payload (
        payload TEXT, part INTEGER, bytes BLOB NOT NULL, PRIMARY KEY (payload, part)
      );
      CREATE TABLE IF NOT EXISTS message_tail_payload_ref (
        cursor INTEGER PRIMARY KEY, payload TEXT NOT NULL
      );
    `)
    const insert = db.prepare(
      'INSERT INTO message_tail_payload VALUES (?, ?, ?)'
    )
    const chunk = Buffer.alloc(128 * 1024)
    for (let part = 0; part < 128; part++) insert.run('abandoned', part, chunk)
    insert.run('published', 0, chunk)
    db.exec("INSERT INTO message_tail_payload_ref VALUES (64, 'published')")
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const clearRows = MessageTailStore.prototype.clearRows
  const sweepRows = MessageTailStore.prototype.sweepLegacyRows
  const timed = <T>(work: () => T) => {
    const start = process.threadCpuUsage()
    const result = work()
    const elapsed = process.threadCpuUsage(start)
    expect((elapsed.user + elapsed.system) / 1000).toBeLessThan(sliceCpuMs)
    return result
  }
  const cleared = vi
    .spyOn(MessageTailStore.prototype, 'clearRows')
    .mockImplementation(function (this: MessageTailStore) {
      return timed(() => clearRows.call(this))
    })
  const sweptRows = vi
    .spyOn(MessageTailStore.prototype, 'sweepLegacyRows')
    .mockImplementation(function (this: MessageTailStore) {
      return timed(() => sweepRows.call(this))
    })

  const sweep = MessageTailStore.prototype.sweepLegacyPayloads
  let passes = 0
  let previous = 128
  let longest = 0
  let tick = 0
  let latest = 0
  let active = true
  const advance = () => {
    tick++
    if (active) void setImmediate().then(advance)
  }
  void setImmediate().then(advance)
  const parked = Promise.withResolvers<void>()
  const swept = Promise.withResolvers<void>()
  let unblock: (() => void) | undefined
  const deletes = vi
    .spyOn(MessageTailStore.prototype, 'sweepLegacyPayloads')
    .mockImplementation(function (this: MessageTailStore, after) {
      if (this.slot !== 0) {
        const next = sweep.call(this, after)
        if (next === undefined) swept.resolve()
        return next
      }
      const start = process.threadCpuUsage()
      const next = sweep.call(this, after)
      const elapsed = process.threadCpuUsage(start)
      longest = Math.max(longest, (elapsed.user + elapsed.system) / 1000)
      expect(tick).toBeGreaterThan(latest)
      latest = tick
      const left = orphanCount()
      expect(previous - left).toBeLessThanOrEqual(2)
      previous = left
      if (++passes === 1) {
        unblock = tail.foreground(sessionId)
        parked.resolve()
      }
      return next
    })
  try {
    tail.firstUse(sessionId)
    await parked.promise
    for (let i = 0; i < 4; i++) await setImmediate()
    expect(passes).toBe(1)
    unblock?.()
    unblock = undefined
    await swept.promise
    expect(orphanCount()).toBe(0)
    expect(
      host.withRecent(sessionId, store =>
        store.messageTailIndex().inMain().other().hasHead()
      )
    ).toBe(false)
    expect(passes).toBeGreaterThanOrEqual(64)
    expect(cleared.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(sweptRows.mock.calls.length).toBeGreaterThan(
      cleared.mock.calls.length
    )
    expect(longest).toBeLessThan(sliceCpuMs)
    expect(
      db
        .prepare(
          "SELECT 1 FROM message_tail_payload WHERE payload = 'published'"
        )
        .get()
    ).toBeDefined()
  } finally {
    active = false
    unblock?.()
    deletes.mockRestore()
    cleared.mockRestore()
    sweptRows.mockRestore()
    db.close()
    await tail.close()
  }
})

test('typed reconstruction keeps its legacy slot until the read finishes', async () => {
  const { append, directory, reader, view, host } = fixture()
  const notice = item('legacy-notice', {
    type: 'notice',
    message: 'from legacy coverage'
  })
  append('legacy', data([notice]))
  const snapshot = view()
  const seed = reader()
  await seed.read(snapshot, 1, {})
  await seed.close()

  const entry = { ...notice, seq: entrySequence(1, 0)! }
  const bytes = serialize(entry)
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    const release = new MessageTailReleases(db, 'message_tail_')
    release.ensure()
    release.stagePayload(entry.seq, 0, bytes)
    release.publish({
      epoch: snapshot.epoch,
      through: rowEndSequence(snapshot.historyRevision)!,
      entries: [
        {
          seq: entry.seq,
          type: 'notice',
          visible: true,
          mode: 'payload',
          value: serialize(bytes.byteLength),
          provider: null
        }
      ]
    })
  } finally {
    db.close()
  }
  // Freshness will replace this head and retire the slot it is in.
  host.withRecent(sessionId, store => {
    store.messageTailIndex()
    const derived = new DatabaseSync(join(directory, derivedFileName))
    derived
      .prepare('UPDATE message_tail_head SET value = ? WHERE id = 1')
      .run(Buffer.from([0]))
    derived.close()
  })

  const tail = reader()
  const reconstructing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const retired = Promise.withResolvers<void>()
  const original = MessageTailReleases.prototype.payload
  const payload = vi
    .spyOn(MessageTailReleases.prototype, 'payload')
    .mockImplementation(async function (this: MessageTailReleases, ...args) {
      reconstructing.resolve()
      await resume.promise
      return original.apply(this, args)
    })
  const originalRetire = MessageTailStore.prototype.finishRetirement
  const retirement = vi
    .spyOn(MessageTailStore.prototype, 'finishRetirement')
    .mockImplementation(function (this: MessageTailStore) {
      originalRetire.call(this)
      retired.resolve()
    })
  const views = vi.spyOn(host, 'historySnapshot')
  const reading = tail.readEntries(snapshot, 1, ['notice'], undefined, false)
  try {
    await reconstructing.promise
    tail.firstUse(sessionId)
    for (let i = 0; i < 4; i++) await setImmediate()
    expect(views).not.toHaveBeenCalled()
    expect(retirement).not.toHaveBeenCalled()
    resume.resolve()
    await expect(reading).resolves.toEqual({
      entries: [entry],
      older: false,
      newer: false
    })
    await retired.promise
    expect(
      host.withRecent(sessionId, store => store.messageTailIndex().slot)
    ).toBe(1)
  } finally {
    resume.resolve()
    await reading.catch(() => {})
    payload.mockRestore()
    retirement.mockRestore()
    views.mockRestore()
    await tail.close()
  }
})

test('a 256-entry typed page slices release fetches and large payload restores', async () => {
  const { append, directory, reader, view } = fixture()
  append('row', data([message(0)]))
  const tail = reader()
  const snapshot = view()
  const text = 'x'.repeat(24 * 1024)
  const multiChunk = 'x'.repeat(releasePayloadChunk + 1)
  const expected = Array.from({ length: 256 }, (_, i) => ({
    ...item(`notice-${i}`, {
      type: 'notice',
      message: i % 16 === 0 ? multiChunk : text
    }),
    seq: entrySequence(1, i)!
  }))
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    const releases = new MessageTailReleases(db, 'message_tail_typed_')
    releases.ensure()
    db.exec('BEGIN')
    try {
      const entries = expected.map(entry => {
        const bytes = serialize(entry)
        for (
          let offset = 0;
          offset < bytes.length;
          offset += releasePayloadChunk
        )
          releases.stagePayload(
            entry.seq,
            offset,
            bytes.subarray(offset, offset + releasePayloadChunk)
          )
        return {
          seq: entry.seq,
          type: 'notice' as const,
          visible: true,
          mode: 'payload' as const,
          value: serialize(bytes.byteLength),
          provider: null
        }
      })
      releases.publish({
        epoch: snapshot.epoch,
        through: rowEndSequence(snapshot.historyRevision)!,
        entries
      })
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.close()
  }

  // Give each fetch a small CPU cost so the real time slice has to yield
  // repeatedly. CPU time excludes the host being scheduled off the thread.
  // Fetches per turn of the loop. A turn ends once its slice's budget is
  // spent, so this counts the work of each turn, not the time it took.
  let fetchesThisTurn = 0
  let longestTurn = 0
  let ticks = 0
  let running = true
  const measureTurn = () => {
    longestTurn = Math.max(longestTurn, fetchesThisTurn)
    fetchesThisTurn = 0
  }
  const charge = () => {
    fetchesThisTurn++
    const until = performance.now() + 0.5
    while (performance.now() < until) {}
  }
  const tick = () => {
    measureTurn()
    ticks++
    if (running) void setImmediate().then(tick)
  }
  const value = MessageTailReleases.prototype.value
  const payload = MessageTailReleases.prototype.payload
  const reads = vi
    .spyOn(MessageTailReleases.prototype, 'value')
    .mockImplementation(function (this: MessageTailReleases, seq) {
      charge()
      return value.call(this, seq)
    })
  const chunks = vi
    .spyOn(MessageTailReleases.prototype, 'payload')
    .mockImplementation(function (
      this: MessageTailReleases,
      seq,
      size,
      check,
      pause
    ) {
      return payload.call(this, seq, size, check, async () => {
        charge()
        await pause?.()
      })
    })
  void setImmediate().then(tick)
  try {
    const result = await tail.readEntries(
      snapshot,
      256,
      ['notice'],
      undefined,
      false
    )
    measureTurn()
    running = false
    expect(result).toEqual({ entries: expected, older: false, newer: false })
    expect(ticks).toBeGreaterThan(10)
    // A slice's budget is about 10 ms, and each fetch here spends 0.5 ms, so a
    // turn holds about 20 fetches. A read that stops yielding holds hundreds.
    expect(longestTurn).toBeLessThanOrEqual(40)
  } finally {
    running = false
    reads.mockRestore()
    chunks.mockRestore()
    await tail.close()
  }
})

test.each([
  {
    mode: 'ordinary',
    file: derivedFileName,
    slot: 0,
    prefix: 'message_tail_'
  },
  {
    mode: 'typed',
    file: 'session.sqlite',
    slot: releaseCoverageSlot,
    prefix: 'message_tail_packed_v1_'
  }
])('a parked $mode build resumes without leaving abandoned checkpoint chunks', async ({
  mode,
  file,
  slot,
  prefix
}) => {
  const { append, reader, view, directory } = fixture()
  append(
    'large-release-point',
    data([
      item('open-tool', {
        type: 'tool.started',
        toolCallId: 'tool',
        turnId: 'turn',
        name: 'Shell',
        kind: 'command',
        input: 'example'
      }),
      item('tool-output', {
        type: 'tool.output',
        toolCallId: 'tool',
        turnId: 'turn',
        text: 'output'.repeat(100_000)
      }),
      ...Array.from({ length: pageRows * 2 }, (_, index) => message(index))
    ])
  )
  const tail = reader()
  const snapshot = view()
  const swept = Promise.withResolvers<void>()
  const sweep = MessageTailStore.prototype.sweepLegacyPayloads
  const legacy = vi
    .spyOn(MessageTailStore.prototype, 'sweepLegacyPayloads')
    .mockImplementation(function (this: MessageTailStore, after) {
      const next = sweep.call(this, after)
      if (this.slot === 1 && next === undefined) swept.resolve()
      return next
    })
  const parks = Array.from({ length: 3 }, () => Promise.withResolvers<string>())
  const published = Promise.withResolvers<void>()
  let unblock: (() => void) | undefined
  let pauses = 0
  const save = MessageTailStore.prototype.stagePayload
  const stage = vi
    .spyOn(MessageTailStore.prototype, 'stagePayload')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      save.apply(this, args)
      if (this.slot !== slot || pauses === parks.length) return
      unblock = tail.foreground(sessionId)
      parks[pauses++]?.resolve(args[0])
    })
  const saveOpen = MessageTailStore.prototype.saveOpen
  const publish = vi
    .spyOn(MessageTailStore.prototype, 'saveOpen')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      saveOpen.apply(this, args)
      if (this.slot === slot && args[0] === snapshot.version)
        published.resolve()
    })
  const ready = () =>
    mode === 'typed'
      ? tail.readEntries(snapshot, 1, ['message.user'], undefined, false)
      : tail.readPrepared(snapshot, 1, { types: ['message.user'] })
  try {
    await tail.readEntries(snapshot, 1, ['message.user'], undefined, false)
    await swept.promise
    legacy.mockClear()
    if (mode === 'typed') tail.requestReleases(snapshot)
    else tail.firstUse(sessionId)
    const abandoned: string[] = []
    for (const park of parks) {
      const key = await park.promise
      abandoned.push(key)
      await setImmediate()
      const parkedStore = new DatabaseSync(join(directory, file), {
        readOnly: true
      })
      try {
        expect(
          parkedStore
            .prepare(
              `SELECT payload FROM ${prefix}payload_ref WHERE cursor = -2`
            )
            .get()
        ).toEqual({ payload: key })
      } finally {
        parkedStore.close()
        unblock?.()
        unblock = undefined
      }
    }
    await published.promise
    await expect.poll(ready).toMatchObject({ entries: [{ id: 'm126' }] })
    for (let turn = 0; turn < 10; turn++) await setImmediate()
    expect(legacy).not.toHaveBeenCalled()

    const db = new DatabaseSync(join(directory, file), {
      readOnly: true
    })
    try {
      for (const key of abandoned)
        expect(
          db
            .prepare(`SELECT 1 FROM ${prefix}payload WHERE payload = ?`)
            .get(key)
        ).toBeUndefined()
      expect(
        db
          .prepare(`
        SELECT count(*) AS orphaned FROM ${prefix}payload AS part
        WHERE NOT EXISTS (
          SELECT 1 FROM ${prefix}payload_ref AS ref
          WHERE ref.payload = part.payload
        )
      `)
          .get()
      ).toEqual({ orphaned: 0 })
    } finally {
      db.close()
    }
  } finally {
    unblock?.()
    stage.mockRestore()
    publish.mockRestore()
    legacy.mockRestore()
    await tail.close()
  }
})

test('a reopened tail resumes clearing an invalid typed slot without a typed rebuild', async () => {
  const { append, reader, view, host, directory } = fixture()
  append('rows', data(Array.from({ length: 64 }, (_, i) => message(i))))
  const snapshot = view()
  const first = reader()
  const point = await first.read(snapshot, 1, {})
  expect(point).toBeDefined()
  const withTyped = <T>(use: (store: MessageTailStore) => T) =>
    host.withRecent(sessionId, root =>
      use(root.messageTailIndex().at(releaseCoverageSlot))
    )
  const chunks = () => {
    const db = new DatabaseSync(join(directory, 'session.sqlite'), {
      readOnly: true
    })
    try {
      return db
        .prepare('SELECT count(*) AS total FROM message_tail_packed_v1_payload')
        .get()?.['total']
    } finally {
      db.close()
    }
  }
  const head = host.withRecent(sessionId, root =>
    root.messageTailIndex().head()
  )!
  withTyped(typed => {
    typed.ensure()
    typed.releases().ensure()
    for (let part = 0; part < 8; part++)
      typed.stagePayload('old-typed-point', part, Buffer.alloc(1024))
    typed.save({ ...head, logic: 'outdated' }, [], {
      messageTailPayload: 'old-typed-point'
    })
  })
  const clear = MessageTailStore.prototype.clearRows
  const interrupted = Promise.withResolvers<void>()
  const cleared = Promise.withResolvers<void>()
  let unblock: (() => void) | undefined
  let firstBatch = true
  const batches = vi
    .spyOn(MessageTailStore.prototype, 'clearRows')
    .mockImplementation(function (this: MessageTailStore) {
      const more = clear.call(this)
      if (this.slot === releaseCoverageSlot) {
        if (firstBatch) {
          firstBatch = false
          unblock = first.foreground(sessionId)
          interrupted.resolve()
        } else if (!more) cleared.resolve()
      }
      return more
    })
  try {
    first.requestReleases(snapshot)
    await interrupted.promise
    expect(withTyped(typed => typed.hasPendingClear())).toBe(true)
    expect(withTyped(typed => typed.stagedPayload())).toBeUndefined()
    expect(chunks()).toBe(6)
  } finally {
    const closed = first.close()
    unblock?.()
    await closed
  }

  const reopened = reader()
  try {
    expect(
      await reopened.readEntries(
        snapshot,
        1,
        ['message.user'],
        undefined,
        false
      )
    ).toBeUndefined()
    await cleared.promise
    expect(chunks()).toBe(0)
    expect(withTyped(typed => typed.hasPendingClear())).toBe(false)
  } finally {
    batches.mockRestore()
    await reopened.close()
  }
})

test('approval holds keep the durable checkpoint before the hold and drain in slices', async () => {
  const { host, directory, append, reader, state, view, full } = fixture()
  const length = 768
  append(
    'hold',
    data([
      ...Array.from({ length: pageRows }, (_, i) => message(i)),
      item('start-hold', { type: 'turn.started', turnId: 'turn' }),
      item('hold-request', {
        type: 'approval.requested',
        turnId: 'turn',
        approvalId: 'hold',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
        ]
      }),
      item('hold-end', {
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'completed'
      }),
      ...Array.from({ length }, (_, i) =>
        item(`held-${i}`, {
          type: 'text.completed',
          turnId: 'later',
          text: 'x'.repeat(8192)
        })
      )
    ])
  )
  const tail = reader()
  const held = view()
  const expected = recentPart(
    full().filter(entry => deliversEntry(entry, {})),
    5,
    {}
  )
  expectWindow(await tail.read(held, 5, {}), expected)
  expect(state()?.cursor).toBe(pageRows)
  expect(state()?.checkpoint.order.pending).toEqual([])
  const db = new DatabaseSync(join(directory, derivedFileName), {
    readOnly: true
  })
  try {
    const largest = db
      .prepare(`
      SELECT max(length(value)) AS bytes FROM (
        SELECT value FROM message_tail_head UNION ALL
        SELECT value FROM message_tail_checkpoint UNION ALL
        SELECT value FROM message_tail_open
      )
    `)
      .get()?.['bytes']
    expect(largest).toBeLessThan(8192)
  } finally {
    db.close()
  }

  append('more held work', data([message(999)]))
  const walk = vi.spyOn(host, 'messageTailPages')
  try {
    expectWindow(await tail.read(view(), 5, {}), expected)
    expect(walk.mock.calls[0]?.[1]).toBe(held.historyRevision)
  } finally {
    walk.mockRestore()
  }

  // A fresh reader resumes at the durable boundary if an append releases the hold.
  const resumed = reader()
  expectWindow(await resumed.read(view(), 5, {}), expected)
  append(
    'resolve hold',
    data([
      item('release', {
        type: 'approval.resolved',
        turnId: 'turn',
        approvalId: 'hold',
        outcome: 'withdrawn'
      })
    ])
  )
  const released = view()
  let counting = true
  let turn = 0
  const tick = () => {
    turn++
    if (counting) void setImmediate().then(tick)
  }
  void setImmediate().then(tick)
  const batches: { turn: number; length: number }[] = []
  const stage = MessageTailStore.prototype.stage
  const writes = vi
    .spyOn(MessageTailStore.prototype, 'stage')
    .mockImplementation(function (this: MessageTailStore, rows) {
      batches.push({ turn, length: rows.length })
      stage.call(this, rows)
    })
  const saveOpen = MessageTailStore.prototype.saveOpen
  const lastWrite = vi
    .spyOn(MessageTailStore.prototype, 'saveOpen')
    .mockImplementation(function (
      this: MessageTailStore,
      version,
      point,
      rows
    ) {
      batches.push({ turn, length: rows?.length ?? 0 })
      saveOpen.call(this, version, point, rows)
    })
  try {
    resumed.committed(sessionId)
    await vi.waitFor(() =>
      expect(
        host.withRecent(
          sessionId,
          store => store.messageTailIndex().open(released.version)?.messages
        )
      ).toBe(pageRows + length + 1)
    )
    expect(batches.reduce((total, batch) => total + batch.length, 0)).toBe(
      length + 1
    )
    expect(Math.max(...batches.map(batch => batch.length))).toBeLessThanOrEqual(
      128
    )
    expect(new Set(batches.map(batch => batch.turn)).size).toBeGreaterThan(3)
  } finally {
    counting = false
    writes.mockRestore()
    lastWrite.mockRestore()
  }
  expectWindow(
    await resumed.read(released, 5, {}),
    recentPart(
      full().filter(entry => deliversEntry(entry, {})),
      5,
      {}
    )
  )
})

test('a first idle message read serves the recent result before preparation', async () => {
  const { directory, append, host, full, view } = fixture()
  append('legacy', data(Array.from({ length: 600 }, (_, i) => message(i))))
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  const snapshot = view()
  const indexed = () =>
    host.withRecent(sessionId, store =>
      store.messageTailIndex().open(snapshot.version)
    )
  try {
    expect(indexed()).toBeUndefined()
    const entries: PublicEntry[] = []
    const { older, newer } = await manager.read(
      { sessionId, messages: 5 },
      async entry => {
        entries.push(entry)
        await setImmediate()
        expect(indexed()).toBeUndefined()
      }
    )
    expect({ entries, older, newer }).toEqual(recentPart(full(), 5, {}))
    await expect.poll(() => indexed()?.messages).toBe(600)
  } finally {
    await manager.close()
  }
})

test.each([
  { mode: 'recent reader', filter: {} },
  { mode: 'raw replay', filter: { raw: true } },
  { mode: 'typed replay', filter: { types: ['message.user'] as const } }
])('a cold read through the $mode keeps its snapshot when a message is appended', async ({
  filter
}) => {
  const { directory, append, full, view } = fixture()
  append('before', data([message(0)]))
  const captured = view()
  const expected = recentPart(
    full().filter(entry => deliversEntry(entry, filter)),
    1,
    {}
  )
  const root = join(directory, '..', '..')
  let appendAfterSnapshot = false
  const openHost = keeperHost.createKeeperHost
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        historySnapshot(id, through) {
          const snapshot = host.historySnapshot(id, through)
          if (appendAfterSnapshot && id === sessionId) {
            appendAfterSnapshot = false
            append('after', data([message(2)]))
          }
          return snapshot
        }
      }
    })
  onTestFinished(() => spy.mockRestore())
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  try {
    appendAfterSnapshot = true
    const entries: PublicEntry[] = []
    const { historyVersion, older, newer } = await manager.read(
      { sessionId, messages: 1, ...filter },
      entry => {
        entries.push(entry)
      }
    )
    expect(historyVersion).toBe(captured.version)
    expect(view().version).not.toBe(captured.version)
    expect({ entries, older, newer }).toEqual(expected)
  } finally {
    await manager.close()
  }
})

test('a warm page reports the last covered slot inside a canonical row', async () => {
  const { directory, view, host, reader } = fixture()
  const store = DurableSessionStore.open(directory)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      starts: [],
      ends: [],
      raw: [],
      display: [
        { type: 'message.user', text: 'first', steer: false },
        { type: 'notice', message: 'filtered' },
        { type: 'message.user', text: 'second', steer: false }
      ].map((event, index) => ({
        type: 'event',
        key: `batch-${index}` as SourceKey,
        event: { ...event, at: 2 }
      }))
    })
  } finally {
    store.close()
  }
  const snapshot = view()
  const canonical = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  const full = [...host.historyPages(snapshot)].flatMap(entries => [
    ...canonical.iterate({ ...snapshot, entries })
  ])
  const tail = reader()
  const first = await tail.read(snapshot, 1, {
    after: null,
    types: ['message.user']
  })
  const messages = full.filter(entry => entry.type === 'message.user')
  expect(first).toMatchObject({
    entries: messages.slice(0, 1),
    newer: true,
    through: messages[0]?.seq
  })
  await expect
    .poll(() => tail.readPrepared(snapshot, 1, { types: ['message.user'] }))
    .toMatchObject({
      entries: messages.slice(1),
      newer: false,
      through: rowEndSequence(snapshot.historyRevision)
    })
})

test('a legacy tail stays readable while a sequenced index is staged and retired in chunks', async () => {
  const { directory, append, reader, state, view, full, host } = fixture()
  append('legacy', data(Array.from({ length: 600 }, (_, i) => message(i))))
  const snapshot = view()
  await reader().read(snapshot, 5, {})
  const db = new DatabaseSync(join(directory, derivedFileName))
  try {
    db.exec('DROP TABLE message_tail_seek_metadata')
    for (const table of ['message_tail_head', 'message_tail_checkpoint']) {
      const update = db.prepare(`UPDATE ${table} SET value = ? WHERE rowid = ?`)
      for (const row of db
        .prepare(`SELECT rowid AS stored_rowid, value FROM ${table}`)
        .all()) {
        const {
          epoch: _,
          sequence: __,
          ...legacy
        } = deserialize(row['value'] as Uint8Array)
        update.run(
          serialize({ ...legacy, logic: `${projectionVersion}:2` }),
          row['stored_rowid'] as number
        )
      }
    }
  } finally {
    db.close()
  }
  const writing = Promise.withResolvers<void>()
  const saved = MessageTailStore.prototype.save
  const watchSave = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, ...args) {
      const result = saved.apply(this, args)
      if (this.slot !== 0 && args[0].cursor > 0) writing.resolve()
      return result
    })
  onTestFinished(() => watchSave.mockRestore())
  const retired = MessageTailStore.prototype.clearRows
  let retireBatches = 0
  const watchRetirement = vi
    .spyOn(MessageTailStore.prototype, 'clearRows')
    .mockImplementation(function (this: MessageTailStore) {
      if (this.slot === 0 && this.retired() === 0) retireBatches++
      return retired.call(this)
    })
  onTestFinished(() => watchRetirement.mockRestore())
  const openHost = keeperHost.createKeeperHost
  let fullReads = 0
  let commit: (() => void) | undefined
  const watchHost = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      commit = () =>
        options.onCommit?.(
          sessionId,
          {
            savedSeq: 0,
            activeTurnId: null,
            resume: undefined,
            display: [],
            raw: [],
            ends: []
          },
          true
        )
      const host = openHost(options)
      return {
        ...host,
        historyPages(...args) {
          fullReads++
          return host.historyPages(...args)
        }
      }
    })
  onTestFinished(() => watchHost.mockRestore())
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  const read = async () => {
    const entries: PublicEntry[] = []
    const result = await manager.read(
      { sessionId, messages: 5, raw: true },
      entry => {
        entries.push(entry)
      }
    )
    return { entries, ...result }
  }
  const expected = recentPart(full(), 5, {})
  const cold = await read()
  expect(cold).toMatchObject({ ...expected, epoch: snapshot.epoch })
  expect(cold.through).toBeUndefined()
  expect(cold.entries.every(({ seq }) => seq === undefined)).toBe(true)
  commit?.()
  await writing.promise
  expect(state()?.epoch).toBeUndefined()
  const during = await read()
  expect(during).toEqual(cold)
  expect(fullReads).toBe(0)
  await vi.waitFor(() => expect(state()?.epoch).toBe(snapshot.epoch))
  await vi.waitFor(async () => {
    const warm = await read()
    expect(warm).toMatchObject({
      ...expected,
      epoch: snapshot.epoch,
      through: rowEndSequence(snapshot.historyRevision)
    })
    expect(warm.entries.every(({ seq }) => Number.isSafeInteger(seq))).toBe(
      true
    )
  })
  await vi.waitFor(() => {
    const legacy = new DatabaseSync(join(directory, derivedFileName), {
      readOnly: true
    })
    try {
      expect(
        legacy
          .prepare('SELECT count(*) AS rows FROM message_tail_message')
          .get()?.['rows']
      ).toBe(0)
    } finally {
      legacy.close()
    }
  })
  expect(retireBatches).toBeGreaterThan(1)
  host.withRecent(sessionId, root => {
    const store = root.messageTailIndex()
    expect(store.slot).toBe(1)
    store.at(0).invalidatePublished(snapshot.version)
    store.invalidatePublished('stale-history-version')
    expect(store.head()?.epoch).toBe(snapshot.epoch)
    expect(store.open(snapshot.version)).toBeDefined()
  })
  expect(fullReads).toBe(0)
})

test('a wide legacy window replays from its own checkpoint', async () => {
  const { directory, append, reader, view } = fixture()
  append('prefix', data(Array.from({ length: 600 }, (_, i) => message(i))))
  append(
    'notices',
    data(
      Array.from({ length: 2100 }, (_, i) =>
        item(`notice-${i}`, { type: 'notice', message: 'between messages' })
      )
    )
  )
  append('last', data([message(600)]))
  const snapshot = view()
  const tail = reader()
  const expected = await tail.read(snapshot, 2, {})
  const db = new DatabaseSync(join(directory, derivedFileName))
  try {
    const row = db
      .prepare('SELECT value FROM message_tail_head WHERE id = 1')
      .get()!
    const {
      epoch: _,
      sequence: __,
      ...legacy
    } = deserialize(row['value'] as Uint8Array)
    db.exec('DROP TABLE message_tail_seek_metadata')
    db.prepare('UPDATE message_tail_head SET value = ?').run(
      serialize({ ...legacy, logic: `${projectionVersion}:2` })
    )
  } finally {
    db.close()
  }
  const range = vi.spyOn(DurableSessionStore.prototype, 'historyPart')
  onTestFinished(() => range.mockRestore())
  const page = await tail.readPrepared(snapshot, 2, {})
  expect(page?.entries).toEqual(
    expected?.entries.map(({ seq: _, ...entry }) => entry)
  )
  expect(range.mock.calls.length).toBeGreaterThan(0)
  expect(range.mock.calls.every(([after]) => after >= 512)).toBe(true)
})

test('an out-of-row checkpoint cannot skip the remainder of a canonical row', async () => {
  const { directory, append, reader, view } = fixture()
  append('prefix', data(Array.from({ length: 256 }, (_, i) => message(i))))
  const store = DurableSessionStore.open(directory)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      starts: [],
      ends: [],
      raw: [],
      display: ['row-first', 'row-middle', 'row-last'].map(text => ({
        type: 'event',
        key: text as SourceKey,
        event: { type: 'message.user', text, steer: false, at: 2 }
      }))
    })
  } finally {
    store.close()
  }
  append('suffix', data(Array.from({ length: 64 }, (_, i) => message(256 + i))))
  const snapshot = view()
  await reader().read(snapshot, 5, {})
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  const canonical: PublicEntry[] = []
  await manager.read({ sessionId }, entry => {
    canonical.push(entry)
  })
  const row = canonical.filter(
    entry => entry.type === 'message.user' && entry.text.startsWith('row-')
  )
  const [first, middle, last] = row
  if (
    first === undefined ||
    middle?.seq === undefined ||
    last?.seq === undefined
  )
    throw Error('Missing fixture messages')
  const db = new DatabaseSync(join(directory, derivedFileName))
  try {
    const checkpoint = db
      .prepare('SELECT value FROM message_tail_checkpoint WHERE cursor = 256')
      .get()
    if (checkpoint === undefined) throw Error('Missing fixture checkpoint')
    const value = deserialize(checkpoint['value'] as Uint8Array)
    value.sequence.through = Number.MAX_SAFE_INTEGER
    db.prepare(
      'UPDATE message_tail_checkpoint SET value = ? WHERE cursor = 256'
    ).run(serialize(value))
  } finally {
    db.close()
  }
  const window = async () => {
    const entries: PublicEntry[] = []
    const result = await manager.read(
      { sessionId, after: first.id, messages: 1 },
      entry => {
        entries.push(entry)
      }
    )
    return { entries, ...result }
  }
  const cold = await window()
  expect(cold.epoch).toBe(snapshot.epoch)
  expect(cold.through).toBeUndefined()
  expect(cold.entries.map(entry => entry.id)).toEqual([middle.id])
  const resumed: PublicEntry[] = []
  await manager.read(
    { sessionId, after: { epoch: snapshot.epoch, seq: middle.seq } },
    entry => {
      resumed.push(entry)
    }
  )
  expect(resumed[0]).toEqual(last)
})

test.each([
  'unreadable',
  'missing sequence'
] as const)('a %s checkpoint answers from the bounded reader while rebuilding', async corruption => {
  const { directory, append, host, full, view, reader } = fixture()
  append('legacy', data(Array.from({ length: 600 }, (_, i) => message(i))))
  const openHost = keeperHost.createKeeperHost
  let feedReads = 0
  const watchHost = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        historyPages(view, options) {
          if (options?.raw) feedReads++
          return host.historyPages(view, options)
        }
      }
    })
  onTestFinished(() => watchHost.mockRestore())
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  const input = { sessionId, messages: 80 }
  const read = async () => {
    const entries: PublicEntry[] = []
    const result = await manager.read(input, entry => {
      entries.push(entry)
    })
    return { entries, ...result }
  }
  try {
    const expected = recentPart(full(), 80, {})
    const snapshot = view()
    await reader().read(snapshot, 80, {})
    const db = new DatabaseSync(join(directory, derivedFileName))
    try {
      const column = db
        .prepare('SELECT value FROM message_tail_checkpoint WHERE cursor = 512')
        .get()
      if (column === undefined) throw Error('Missing fixture checkpoint')
      const { sequence: _, ...legacy } = deserialize(
        column['value'] as Uint8Array
      )
      const value =
        corruption === 'unreadable' ? Buffer.from([0]) : serialize(legacy)
      expect(
        db
          .prepare(
            'UPDATE message_tail_checkpoint SET value = ? WHERE cursor = 512'
          )
          .run(value).changes
      ).toBe(1)
    } finally {
      db.close()
    }
    const repaired = await read()
    expect(repaired).toMatchObject({ ...expected, epoch: snapshot.epoch })
    expect(repaired.through).toBeUndefined()
    expect(repaired.entries.every(({ seq }) => seq === undefined)).toBe(true)
    expect(feedReads).toBe(0)
    await expect.poll(async () => (await read()).through).toBeDefined()
    expect(feedReads).toBe(0)
  } finally {
    await manager.close()
  }
})

test('a message window preserves approvals, raw diagnostics, compaction and tool lifecycles', async () => {
  const { directory, append, reader, view, full } = fixture()
  const start = item('open-tool', {
    type: 'tool.started',
    turnId: 'turn',
    toolCallId: 'tool',
    name: 'Shell',
    kind: 'command',
    input: 'pwd'
  })
  if (start.type !== 'tool.started') throw new Error('Expected tool start')
  append(
    'prefix',
    data([
      item('early-compaction', {
        type: 'compaction.started',
        turnId: null,
        attemptId: 'old-attempt'
      }),
      start,
      item('start', { type: 'turn.started', turnId: 'turn' }),
      item('ask', {
        type: 'approval.requested',
        turnId: 'turn',
        approvalId: 'approval',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'yes', origin: 'request', effect: 'approve', scope: 'once' }
        ]
      }),
      ...Array.from({ length: 300 }, (_, i) => message(i)),
      item('end', {
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'stopped'
      }),
      ...Array.from({ length: 131 }, (_, i) => message(i + 300))
    ])
  )
  const tail = reader()
  const verify = async () => {
    const entries = full()
    const filters = [
      {},
      { raw: true },
      {
        types: [
          'message.user',
          'compaction.finished',
          'tool.completed'
        ] as const
      },
      { types: ['text.completed', 'raw'] as const },
      { types: ['notice'] as const },
      { types: [] as readonly PublicEntry['type'][] }
    ]
    for (const filter of filters) {
      const delivered = entries.filter(entry => deliversEntry(entry, filter))
      for (const direction of [
        {},
        { after: null },
        { after: 'm201' },
        { before: 'm299' },
        { after: 'unknown' }
      ]) {
        const input = { ...filter, ...direction }
        expectWindow(
          await tail.read(view(), 5, input),
          recentPart(delivered, 5, input)
        )
      }
    }
  }
  await verify()
  append('resolution', [
    ...data([
      item('resolve', {
        type: 'approval.resolved',
        turnId: 'turn',
        approvalId: 'approval',
        outcome: 'withdrawn'
      }),
      stopOpenTool({ start, output: ['partial'] }, 2),
      item('late', {
        type: 'tool.completed',
        toolCallId: 'tool',
        status: 'completed',
        output: 'late'
      }),
      item('vendor-frame', { type: 'raw', frame: { vendor: true } })
    ]),
    { type: 'invalid entry' }
  ])
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    db.exec(
      'DROP TABLE IF EXISTS recent_messages; DROP TABLE IF EXISTS reader_cache_v2'
    )
  } finally {
    db.close()
  }
  await verify()
  expect(full().some(entry => entry.id === 'late')).toBe(false)
})

test('the message index follows a fork seed and then a replacement', async () => {
  const { directory, definition, files, append, reader, view, full } = fixture()
  const store = DurableSessionStore.open<JsonValue>(directory)
  try {
    store.setInitialFork({ vendorSessionId: 'parent' }, { kind: 'latest' })
    store.stageCreation(
      {
        providerId: definition.providerId,
        settings: definition.settings,
        declaredTools: definition.declaredTools
      },
      data([
        ...Array.from({ length: 79 }, (_, i) => message(i)),
        item('forked', {
          type: 'session.forked',
          from: {
            sessionId: 'parent',
            bindingId: 'parent-binding',
            throughTurn: null,
            ephemeral: false
          }
        })
      ]).map((change, index) => ({
        type: 'change',
        incarnation,
        definition,
        resume: undefined,
        change,
        cursor: { entry: index + 1, eventIndex: null }
      }))
    )
  } finally {
    store.close()
  }
  const tail = reader()
  const verify = async () => {
    const expected = full().filter(entry => deliversEntry(entry, {}))
    for (const direction of [{}, { before: 'm78' }, { after: 'm78' }])
      expectWindow(
        await tail.read(view(), 5, direction),
        recentPart(expected, 5, direction)
      )
  }
  await verify()
  const seedEpoch = view().epoch
  const resumed = DurableSessionStore.open<JsonValue>(directory)
  try {
    await resumed.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: { vendorSessionId: 'new-fork', extra: { ephemeral: true } },
      display: [],
      raw: [],
      ends: []
    })
  } finally {
    resumed.close()
  }
  expect(full()).toContainEqual(
    expect.objectContaining({
      type: 'session.forked',
      from: expect.objectContaining({ ephemeral: true })
    })
  )
  await verify()
  expect(view().epoch).not.toBe(seedEpoch)
  const previousEpoch = view().epoch
  const next = 'next-incarnation' as Incarnation
  const destination = files.incarnation(sessionId, next)
  const nextDefinition = { ...definition, incarnation: next }
  DurableSessionStore.create(destination, nextDefinition).close()
  append(
    'next',
    data(Array.from({ length: 20 }, (_, i) => message(i + 79))),
    destination
  )
  files.withIndex(sessionId, index =>
    files.promoteReplacement(
      index,
      {
        input: {
          sessionId,
          operationId: 'replacement',
          expected: { incarnation, historyRevision: 81 },
          mode: { kind: 'fresh' },
          historyChange: item('replacement', {
            type: 'notice',
            message: 'replacement'
          }) as JsonValue
        },
        definition: nextDefinition,
        result: { from: incarnation, to: next, status: 'confirmed' },
        step: 'committed'
      },
      82,
      true
    )
  )
  await verify()
  expect(view().epoch).toBe(previousEpoch)
  files.withIndex(sessionId, index => {
    const plan = index.replacements()[0]
    if (plan === undefined) throw Error('No committed replacement')
    index.saveReplacement({
      ...plan,
      result: { ...plan.result, firstPrompt: 'pending' }
    })
    expect(view().epoch).toBe(previousEpoch)
    index.saveReplacement({
      ...plan,
      input: {
        ...plan.input,
        historyChange: item('replacement', {
          type: 'notice',
          message: 'corrected marker'
        }) as JsonValue
      }
    })
  })
  expect(view().epoch).not.toBe(previousEpoch)
})

test('an unprepared display window preserves corruption diagnostics and their bytes', async () => {
  const { directory, append, full } = fixture()
  append(
    'messages',
    data([
      ...Array.from({ length: 300 }, (_, i) => message(i)),
      item('diagnostic', {
        type: 'raw',
        issue: 'bad row',
        frame: { useful: true }
      }),
      item('final-notice', { type: 'notice', message: 'trailer' })
    ])
  )
  const store = DurableSessionStore.open<JsonValue>(directory)
  try {
    await store.commit({
      savedSeq: 0,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'damaged-raw' as SourceKey,
          at: 1,
          frame: 'original'
        }
      ],
      ends: []
    })
  } finally {
    store.close()
  }
  const bytes = Buffer.from('bad raw BLOB')
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    db.prepare(
      'UPDATE history_raw SET value = ? WHERE position = (SELECT MAX(position) FROM history)'
    ).run(bytes)
  } finally {
    db.close()
  }
  const baseline = full()
  // Keep preparation out of the way so each assertion exercises the cold
  // fallback. A typed selection bypasses the optional recent cache.
  const originalOpen = keeperHost.createKeeperHost
  const hook = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const opened = originalOpen(options)
      return {
        ...opened,
        async withRecentReader() {
          throw new UnreadableMessageTail('fixture: index unavailable')
        }
      }
    })
  onTestFinished(() => hook.mockRestore())
  const manager = await createTestSessionManager({
    dataDirectory: join(directory, '..', '..'),
    socketRoot: join(directory, '..', '..'),
    keeperBinary: 'unused',
    providers: []
  })
  try {
    const entries: PublicEntry[] = []
    const selection = {
      types: ['message.user', 'text.completed', 'raw', 'notice']
    } as const
    const result = await manager.read(
      { sessionId, messages: 3, ...selection },
      entry => {
        entries.push(entry)
      }
    )
    const expected = recentPart(
      baseline.filter(entry => deliversEntry(entry, selection)),
      3,
      {}
    )!
    expect({ entries, older: result.older, newer: result.newer }).toEqual(
      expected
    )
    expect(entries).toContainEqual(
      expect.objectContaining({
        type: 'raw',
        issue: expect.any(String),
        frame: { encoding: 'base64', bytes: bytes.toString('base64') }
      })
    )
  } finally {
    await manager.close()
  }
})

test('warm display windows preserve raw slots without decoding vendor payloads', async () => {
  const { directory, host, append, reader, view } = fixture()
  append('user', data([message(0)]))
  const key = (byteOffset: number, kind: string) =>
    sourceKey({
      anchor: { incarnation, connection: stdio, dir: 'in', seq: 0, byteOffset },
      kind
    })
  const store = DurableSessionStore.open<JsonValue>(directory)
  try {
    await store.commit({
      savedSeq: 0,
      activeTurnId: null,
      resume: undefined,
      display: [
        {
          type: 'event',
          key: key(10, 'display'),
          event: {
            type: 'text.completed',
            text: 'answer',
            turnId: 'turn',
            at: 1
          }
        }
      ],
      raw: [5, 15].map(byteOffset => ({
        type: 'raw' as const,
        key: key(byteOffset, 'raw'),
        at: 2,
        frame: { large: 'x'.repeat(256 * 1024) }
      })),
      ends: []
    })
  } finally {
    store.close()
  }
  const snapshot = view()
  const full = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  const all = [...host.historyPages(snapshot, { raw: true })].flatMap(
    entries => [...full.iterate({ ...snapshot, entries })]
  )
  const decode = vi.spyOn(
    DurableSessionStore.prototype as unknown as {
      decodeRawHistory(): Uint8Array
    },
    'decodeRawHistory'
  )
  try {
    const tail = reader()
    const expected = recentPart(
      all.filter(entry => deliversEntry(entry, {})),
      2,
      {}
    )
    expect(await tail.read(snapshot, 2, {})).toMatchObject(expected!)
    expect(await tail.readPrepared(snapshot, 2, {})).toMatchObject(expected!)
    expect(decode).not.toHaveBeenCalled()
    expect(await tail.readPrepared(snapshot, 2, { raw: true })).toMatchObject(
      recentPart(all, 2, {})!
    )
    expect(decode).toHaveBeenCalled()
  } finally {
    decode.mockRestore()
  }
})

test.each([
  'missing',
  'inline',
  'side table',
  'damaged payload'
] as const)('a warm window handles %s raw-slot metadata', async kind => {
  const { host, directory, append, reader, view, full } = fixture()
  append('user', data([message(0)]))
  const store = DurableSessionStore.open<JsonValue>(directory)
  try {
    await store.commit({
      savedSeq: 0,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'legacy' as SourceKey,
          at: 1,
          frame: 'vendor output'
        }
      ],
      ends: []
    })
  } finally {
    store.close()
  }
  append('assistant', data([message(1)]))

  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    const row = db
      .prepare("SELECT position, value FROM history WHERE source = 'keeper'")
      .get()!
    const { rawKeys: _rawKeys, ...legacy } = decodeSavedValue(
      row['value'] as Uint8Array
    ) as Record<string, unknown>
    db.prepare('UPDATE history SET value = ? WHERE position = ?').run(
      encodeSavedValue(
        kind === 'inline' ? { ...legacy, rawKeys: 'invalid keys' } : legacy
      ),
      row['position']!
    )
    if (kind === 'side table')
      db.prepare('INSERT INTO history_raw_slots VALUES (?, ?)').run(
        row['position']!,
        encodeSavedValue(['valid key', 42])
      )
    if (kind === 'damaged payload') {
      db.prepare('UPDATE history_raw SET value = ? WHERE position = ?').run(
        Buffer.from('invalid legacy raw payload'),
        row['position']!
      )
      db.prepare('DELETE FROM history_raw_slots WHERE position = ?').run(
        row['position']!
      )
    }
  } finally {
    db.close()
  }
  const snapshot = view()
  // Recreate a prepared index from the previous reader, which counted full
  // raw frames and had no per-row layout.
  const pages = host.messageTailPages
  const oldPages = vi
    .spyOn(host, 'messageTailPages')
    .mockImplementation((view, from, through) =>
      pages(view, from, through, true)
    )
  try {
    await reader().read(snapshot, 2, {})
  } finally {
    oldPages.mockRestore()
  }

  if (kind === 'damaged payload') {
    const expected = full().filter(entry => deliversEntry(entry, {}))
    expect(expected).toContainEqual(
      expect.objectContaining({ type: 'raw', issue: expect.any(String) })
    )
    const root = join(directory, '..', '..')
    const manager = await createTestSessionManager({
      dataDirectory: root,
      socketRoot: root,
      keeperBinary: 'unused',
      providers: []
    })
    try {
      const actual: PublicEntry[] = []
      await manager.read({ sessionId, messages: 2 }, entry => {
        actual.push(entry)
      })
      expect(actual.map(({ seq: _, ...entry }) => entry)).toEqual(expected)
    } finally {
      await manager.close()
    }
    return
  }

  const decode = vi.spyOn(
    DurableSessionStore.prototype as unknown as {
      decodeRawHistory(): Uint8Array
    },
    'decodeRawHistory'
  )
  try {
    const tail = reader()
    expect(await tail.readPrepared(snapshot, 2, {})).toMatchObject({
      entries: [{ id: 'm0' }, { id: 'm1' }],
      through: rowEndSequence(snapshot.historyRevision)
    })
    expect(decode).toHaveBeenCalledTimes(1)
    decode.mockClear()
    expect(await tail.read(snapshot, 2, {})).toMatchObject({
      entries: [{ id: 'm0' }, { id: 'm1' }],
      through: rowEndSequence(snapshot.historyRevision)
    })
    expect(decode).not.toHaveBeenCalled()
    decode.mockClear()
    expect(await reader().readPrepared(snapshot, 2, {})).toMatchObject({
      through: rowEndSequence(snapshot.historyRevision)
    })
    expect(decode).not.toHaveBeenCalled()
  } finally {
    decode.mockRestore()
  }
})

// The slice budget is shared by the whole process, and other tests in this
// file move it with clocks of their own. This one starts ahead of them all.
let slicedClock = 1e9
test.each(
  (['prepared-index', 'readRecent', 'whole-walk'] as const).flatMap(path =>
    (['tail', 'before', 'after'] as const).map(side => ({ path, side }))
  )
)('a $path read $side of large rows reads a bounded part per turn and returns the same page', async ({
  path,
  side
}) => {
  const { directory, append, full, view, reader, host } = fixture()
  const rowBytes = 48 * 1024
  // Every page is far over one part. The approval closes in a later part of
  // the page than its turn, so the order depends on seeing the whole page.
  const rows = Array.from({ length: 192 }, (_, i) =>
    i % 64 === 5
      ? item(`start${i}`, { type: 'turn.started', turnId: `turn${i}` })
      : i % 64 === 6
        ? item(`ask${i}`, {
            type: 'approval.requested',
            approvalId: `approval${i - 6}`,
            subject: { kind: 'command', command: 'x'.repeat(rowBytes) },
            choices: [
              {
                id: 'allow',
                origin: 'request',
                effect: 'approve',
                scope: 'once'
              }
            ],
            turnId: `turn${i - 1}`
          })
        : i % 64 === 7
          ? item(`end${i}`, {
              type: 'turn.completed',
              turnId: `turn${i - 2}`,
              outcome: 'completed'
            })
          : i % 64 === 40
            ? item(`close${i}`, {
                type: 'approval.resolved',
                approvalId: `approval${i - 40}`,
                outcome: 'withdrawn',
                turnId: `turn${i - 35}`
              })
            : item(`m${i}`, {
                type: 'message.user',
                text: `${i}`.padEnd(rowBytes, 'x'),
                steer: false
              })
  )
  append('large', data(rows))
  const raw = path !== 'readRecent'
  const snapshot = view()
  const project = createSequencedProjection(checkpoint =>
    createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      checkpoint
    )
  )
  const all =
    path === 'prepared-index'
      ? [...host.historyPages(snapshot, { raw: true })].flatMap(entries => [
          ...project.iterate({ ...snapshot, entries })
        ])
      : full()
  // Held closures move ahead of their turn, so the fixture must hold some.
  expect(all.map(entry => entry.id)).not.toEqual(rows.map(row => row.id))
  const direction =
    side === 'tail'
      ? {}
      : side === 'before'
        ? { before: 'm130' }
        : { after: 'm20' }
  if (path === 'prepared-index') await reader().read(snapshot, 5, { raw })

  const root = join(directory, '..', '..')
  const report = vi.fn()
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: [],
    report
  })
  onTestFinished(() => manager.close())
  let turn = 0
  let largest = 0
  let turns = 0
  const part = DurableSessionStore.prototype.historyPart
  const watch = vi
    .spyOn(DurableSessionStore.prototype, 'historyPart')
    .mockImplementation(function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      const result = part.apply(this, args)
      turn += result.entries.reduce(
        (bytes, entry) =>
          bytes +
          (entry.type === 'change' ? JSON.stringify(entry.change) : '').length,
        0
      )
      largest = Math.max(largest, turn)
      return result
    })
  let watching = true
  const tick = () => {
    if (turn > 0) {
      turns++
      // No statement or transaction may stay open while the loop runs.
      assertNoHistoryReadLock(directory)
    }
    turn = 0
    if (watching) void setImmediate().then(tick)
  }
  void setImmediate().then(tick)
  // Every pause point finds its slice used up.
  const now = vi.spyOn(performance, 'now').mockImplementation(() => {
    slicedClock += 20
    return slicedClock
  })
  const entries: PublicEntry[] = []
  try {
    const { older, newer } = await manager.read(
      { sessionId, messages: 40, raw, ...direction },
      entry => {
        entries.push(entry)
      }
    )
    expect({ entries, older, newer }).toEqual(recentPart(all, 40, direction))
  } finally {
    watching = false
    now.mockRestore()
    watch.mockRestore()
  }
  expect(report.mock.calls.map(([note]) => note.message)).toContainEqual(
    expect.stringMatching(new RegExp(`message-page .* path=${path} `))
  )
  expect(turns).toBeGreaterThan(5)
  // A part ends with the row that reaches 128 KiB, here the third large one.
  expect(largest).toBeLessThan(3.5 * rowBytes)
})

test.each(
  (['prepared-index', 'readRecent', 'whole-walk'] as const).flatMap(path =>
    (['rewrite', 'append'] as const).map(change => ({ path, change }))
  )
)('a $path read never mixes versions after a $change between its parts', async ({
  path,
  change
}) => {
  const { directory, append, full, view, reader } = fixture()
  const text = (version: string, i: number) =>
    `${version} ${i} `.padEnd(48 * 1024, 'x')
  append(
    'large',
    data(
      Array.from({ length: 40 }, (_, i) =>
        item(`m${i}`, {
          type: 'message.user',
          text: text('old', i),
          steer: false
        })
      )
    )
  )
  const raw = path !== 'readRecent'
  const before = view()
  if (path === 'prepared-index') await reader().read(before, 5, { raw })

  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  const rewrite = () => {
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      const save = db.prepare('UPDATE history SET value = ? WHERE position = ?')
      for (const row of db
        .prepare('SELECT position, value FROM history')
        .all()) {
        const value = JSON.stringify(
          decodeSavedValue(row['value'] as Uint8Array)
        )
        save.run(
          encodeSavedValue(JSON.parse(value.replaceAll('old ', 'new '))),
          row['position']!
        )
      }
    } finally {
      db.close()
    }
  }
  let changed = false
  const part = DurableSessionStore.prototype.historyPart
  const watch = vi
    .spyOn(DurableSessionStore.prototype, 'historyPart')
    .mockImplementation(function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      const result = part.apply(this, args)
      // Runs while the read is parked after its first part.
      if (!changed && result.more) {
        changed = true
        void setImmediate().then(() =>
          change === 'rewrite'
            ? rewrite()
            : append('later', data([message(40)]))
        )
      }
      return result
    })
  const now = vi.spyOn(performance, 'now').mockImplementation(() => {
    slicedClock += 20
    return slicedClock
  })
  const entries: PublicEntry[] = []
  let result: Awaited<ReturnType<typeof manager.read>>
  try {
    result = await manager.read({ sessionId, messages: 20, raw }, entry => {
      entries.push(entry)
    })
  } finally {
    now.mockRestore()
    watch.mockRestore()
  }
  expect(changed).toBe(true)
  const after = view()
  const served = change === 'rewrite' ? after : before
  const version = change === 'rewrite' ? 'new' : 'old'
  expect(full().length).toBe(change === 'rewrite' ? 40 : 41)
  expect(after.epoch === before.epoch).toBe(change === 'append')
  expect(result).toMatchObject({
    epoch: served.epoch,
    historyVersion: served.version,
    older: true,
    newer: false
  })
  expect(
    entries.map(entry => (entry.type === 'message.user' ? entry.text : ''))
  ).toEqual(Array.from({ length: 20 }, (_, i) => text(version, i + 20)))
})

test.each(
  (['read', 'readConversation', 'readTurns'] as const).flatMap(method =>
    (['rewrite', 'append'] as const).map(change => ({ method, change }))
  )
)('$method() says where the active conversation began in the version it returns, after a $change', async ({
  method,
  change
}) => {
  const { directory, append, view } = fixture()
  const compactedTurn = (turn: string) =>
    data([
      item(`${turn}-start`, { type: 'turn.started', turnId: turn }),
      item(`${turn}-compacted`, {
        type: 'compaction.finished',
        turnId: turn,
        attemptId: turn,
        outcome: 'completed',
        message: null
      }),
      item(`${turn}-end`, {
        type: 'turn.completed',
        turnId: turn,
        outcome: 'completed'
      })
    ])
  append(
    'large',
    data(
      Array.from({ length: pageRows * 2 }, (_, i) =>
        item(`m${i}`, {
          type: 'message.user',
          text: 'x'.repeat(16 * 1024),
          steer: false
        })
      )
    )
  )
  append('first', compactedTurn('first'))
  const before = view()
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  onTestFinished(() => manager.close())
  // A repair of saved history that takes the compaction away.
  const rewrite = () => {
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec('DELETE FROM compaction_marks')
      db.exec('UPDATE history SET value = value')
    } finally {
      db.close()
    }
  }
  let changed = false
  /** Runs while the read is parked after its first rows. */
  const changeOnce = () => {
    if (changed) return
    changed = true
    void setImmediate().then(() =>
      change === 'rewrite'
        ? rewrite()
        : append('second', compactedTurn('second'))
    )
  }
  const { historyPart, historyRange } = DurableSessionStore.prototype
  const parts = vi
    .spyOn(DurableSessionStore.prototype, 'historyPart')
    .mockImplementation(function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      changeOnce()
      return historyPart.apply(this, args)
    })
  const ranges = vi
    .spyOn(DurableSessionStore.prototype, 'historyRange')
    .mockImplementation(function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      changeOnce()
      return historyRange.apply(this, args)
    })
  const now = vi.spyOn(performance, 'now').mockImplementation(() => {
    slicedClock += 20
    return slicedClock
  })
  const summaries = vi.spyOn(DurableSessionStore.prototype, 'historySummary')
  view()
  expect(summaries).not.toHaveBeenCalled()
  summaries.mockRestore()
  const said = async () => {
    if (method === 'read')
      return manager.read({ sessionId, messages: 20, raw: true }, () => {})
    if (method === 'readConversation')
      return manager.readConversation({ sessionId })
    const turns = manager.readTurns({ sessionId })
    let next = await turns.next()
    while (next.done !== true) next = await turns.next()
    return next.value
  }
  let result: Awaited<ReturnType<typeof said>>
  try {
    result = await said()
  } finally {
    now.mockRestore()
    parts.mockRestore()
    ranges.mockRestore()
  }
  expect(changed).toBe(true)
  const after = view()
  const served = change === 'rewrite' ? after : before
  expect(before.compactions).toHaveLength(1)
  expect(after.compactions).toHaveLength(change === 'rewrite' ? 0 : 2)
  expect(result).toMatchObject({
    historyVersion: served.version,
    activeFrom: activeFromOf(served.compactions)
  })
})

test('packed pages return all requested ranges by default and resume after a byte limit', async () => {
  const { append, reader, view, host } = fixture()
  const notices = Array.from({ length: 4 }, (_, i) =>
    item(`sparse-${i}`, { type: 'notice', message: `range ${i}` })
  )
  for (const notice of notices) {
    append(
      notice.id,
      data([...Array.from({ length: 320 }, (_, i) => message(i)), notice])
    )
  }
  const snapshot = view()
  const tail = reader()
  try {
    tail.requestReleases(snapshot)
    await expect
      .poll(
        () =>
          host.withRecent(sessionId, store =>
            store
              .messageTailIndex()
              .at(releaseCoverageSlot)
              .releases()
              .through(snapshot.epoch)
          ),
        { timeout: 10_000 }
      )
      .toBe(rowEndSequence(snapshot.historyRevision))
    const uncapped = await vi.waitFor(async () => {
      const result = await tail.readEntries(
        snapshot,
        20,
        ['notice'],
        undefined,
        false
      )
      expect(result).toBeDefined()
      return result!
    })
    expect(uncapped.entries.map(e => e.id)).toEqual(notices.map(e => e.id))
    expect(uncapped).toMatchObject({ older: false, newer: false })

    const limit = 1024 * 1024
    const first = await vi.waitFor(async () => {
      const result = await tail.readEntries(
        snapshot,
        20,
        ['notice'],
        undefined,
        false,
        limit
      )
      expect(result).toBeDefined()
      return result!
    })
    expect(first.entries.map(e => e.id)).toEqual(['sparse-2', 'sparse-3'])
    expect(first.older).toBe(true)
    const second = await tail.readEntries(
      snapshot,
      20,
      ['notice'],
      first.entries[0]!.seq,
      false,
      limit
    )
    expect(second?.entries.map(e => e.id)).toEqual(['sparse-0', 'sparse-1'])
    expect(second).toMatchObject({ older: false, newer: true })
    const history = vi.spyOn(host, 'messageTailPages')
    try {
      expect(
        await tail.readEntries(
          snapshot,
          20,
          ['approval.requested'],
          undefined,
          false
        )
      ).toEqual({ entries: [], older: false, newer: false })
      expect(history).not.toHaveBeenCalled()
    } finally {
      history.mockRestore()
    }
  } finally {
    await tail.close()
  }
})

test('a packed page delivers the newest match in a huge release before shortening the page', async () => {
  const { directory, view, reader, host } = fixture()
  const store = DurableSessionStore.open(directory)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      ends: [],
      raw: [],
      display: Array.from({ length: 1030 }, (_, i) => ({
        type: 'event',
        key: `large-release-${i}` as SourceKey,
        event: {
          type: 'notice',
          at: 2,
          message: i === 1029 ? 'last'.repeat(300_000) : String(i)
        }
      }))
    })
  } finally {
    store.close()
  }

  const snapshot = view()
  const canonical = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  const entries = [...host.historyPages(snapshot)]
    .flatMap(rows => [...canonical.iterate({ ...snapshot, entries: rows })])
    .filter(entry => entry.type === 'notice')
  const published = Promise.withResolvers<void>()
  const tail = reader(undefined, message => {
    if (message.includes('state=complete')) published.resolve()
    if (message.startsWith('Could not')) published.reject(new Error(message))
  })
  try {
    tail.requestReleases(snapshot)
    await published.promise
    const create = tailSave.createMessageTailSaver
    let decodes = 0
    let responsive = false
    const probe = vi
      .spyOn(tailSave, 'createMessageTailSaver')
      .mockImplementation(() => {
        const saver = create()
        return {
          ...saver,
          async decode<T>(...input: Parameters<typeof saver.decode>) {
            decodes++
            void setImmediate().then(() => {
              responsive = true
            })
            return saver.decode<T>(...input)
          }
        }
      })
    onTestFinished(() => probe.mockRestore())
    const last = await tail.readEntries(
      snapshot,
      1,
      ['notice'],
      undefined,
      false
    )
    expect(last).toEqual({
      entries: entries.slice(-1),
      older: true,
      newer: false
    })
    expect(decodes).toBe(1)
    expect(responsive).toBe(true)
    const previous = await tail.readEntries(
      snapshot,
      1,
      ['notice'],
      last!.entries[0]!.seq,
      false
    )
    expect(previous).toEqual({
      entries: entries.slice(-2, -1),
      older: true,
      newer: true
    })
  } finally {
    await tail.close()
  }
})

test('a small raw release recovers its canonical envelope without reading its oversized source row', async () => {
  const { directory, view, reader, host } = fixture()
  const store = DurableSessionStore.open(directory)
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      ends: [],
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'large' as SourceKey,
          at: 4,
          frame: { text: 'x'.repeat(300 * 1024) }
        },
        {
          type: 'raw',
          key: 'small' as SourceKey,
          at: 5,
          label: 'note',
          frame: { text: 'small' }
        }
      ]
    })
  } finally {
    store.close()
  }
  const snapshot = view()
  const canonical = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  const expected = [...host.historyPages(snapshot, { raw: true })]
    .flatMap(rows => [...canonical.iterate({ ...snapshot, entries: rows })])
    .filter(entry => entry.type === 'raw')
  const published = Promise.withResolvers<void>()
  const tail = reader(undefined, message => {
    if (message.includes('state=complete')) published.resolve()
    if (message.startsWith('Could not')) published.reject(new Error(message))
  })
  try {
    tail.requestReleases(snapshot)
    await published.promise
    const source = vi.spyOn(host, 'messageTailPages')
    try {
      expect(
        await tail.readEntries(snapshot, 1, ['raw'], undefined, true)
      ).toEqual({ entries: expected.slice(-1), older: true, newer: false })
      expect(source).not.toHaveBeenCalled()
      expect(
        await tail.readEntries(snapshot, 1, ['raw'], undefined, false)
      ).toEqual({ entries: [], older: false, newer: false })
    } finally {
      source.mockRestore()
    }
  } finally {
    await tail.close()
  }
})

test.each([
  false,
  true
])('packed continuation preserves an unknown checkpoint budget after append (restart: %s)', async restart => {
  const { append, host, reader, view } = fixture()
  append(
    'large-prefix',
    data(
      Array.from({ length: 200 }, (_, i) =>
        item(`large-prefix-${i}`, {
          type: 'message.user',
          text: 'x'.repeat(3000),
          steer: false
        })
      )
    )
  )
  const initial = view()
  let tail = reader()
  // A read can be answered by folding the rows a build has not reached, so
  // only the coverage says that the build is done.
  const cover = (snapshot: ReturnType<typeof view>) => {
    tail.requestReleases(snapshot)
    return expect
      .poll(
        () =>
          host.withRecent(sessionId, store =>
            store
              .messageTailIndex()
              .at(releaseCoverageSlot)
              .releases()
              .through(snapshot.epoch)
          ),
        { timeout: 10_000 }
      )
      .toBe(rowEndSequence(snapshot.historyRevision))
  }
  try {
    await cover(initial)
    expect(
      host.withRecent(sessionId, store =>
        store.messageTailIndex().at(releaseCoverageSlot).head()
      )
    ).toMatchObject({ cursor: 192, savedCheckpoint: 0 })
    if (restart) {
      await tail.close()
      tail = reader()
    }
    append(
      'notice',
      data([item('small-latest', { type: 'notice', message: 'ready' })])
    )
    const updated = view()
    await cover(updated)
    const history = vi.spyOn(host, 'messageTailPages')
    try {
      const page = await tail.readEntries(
        updated,
        1,
        ['notice'],
        undefined,
        false
      )
      expect(page?.entries).toMatchObject([{ id: 'small-latest' }])
      expect(history).not.toHaveBeenCalled()
    } finally {
      history.mockRestore()
    }
  } finally {
    await tail.close()
  }
})

test('a timed build reports how its index saves split', async () => {
  const { append, host, view } = fixture()
  append('messages', data(Array.from({ length: 300 }, (_, i) => message(i))))
  const splits: string[] = []
  const covered = Promise.withResolvers<void>()
  const tail = createMessageTail(
    host,
    undefined,
    undefined,
    () => {},
    note => {
      if (note.includes('state=complete')) covered.resolve()
    },
    step => ({
      start: () => ({ phase() {}, end() {} }),
      finish(_details, _wall, writer) {
        if (step === 'typed-release-coverage' && writer !== undefined)
          splits.push(writer.writeDiagnostics())
      }
    })
  )
  try {
    tail.requestReleases(view())
    await covered.promise
    expect(splits).toHaveLength(1)
    expect(splits[0]).toMatch(
      /^indexSaves=[1-9]\d* indexSaveMs=lock:[\d.]+,write:[\d.]+,commit:[\d.]+ longestIndexSaveMs=lock:/
    )
  } finally {
    await tail.close()
  }
})

const typedFixture = () => {
  const base = fixture()
  const builds: string[] = []
  const waiting: (() => void)[] = []
  const tail = base.reader(undefined, note => {
    if (!note.startsWith('typed-release-coverage build ')) return
    builds.push(note)
    if (note.includes('state=complete'))
      for (const resolve of waiting.splice(0)) resolve()
  })
  onTestFinished(() => tail.close())
  const cover = async () => {
    const done = new Promise<void>(resolve => waiting.push(resolve))
    tail.requestReleases(base.view())
    await done
    return base.host.withRecent(
      sessionId,
      store =>
        store
          .messageTailIndex()
          .at(releaseCoverageSlot)
          .releases()
          .through(base.view().epoch)!
    )
  }
  const commit = (
    seq: number,
    entries: readonly ReturnType<typeof item>[],
    frames: readonly string[]
  ) => {
    const store = DurableSessionStore.open<JsonValue>(base.directory)
    try {
      store.appendHistory(`commit-${seq}`, data(entries))
      return store.commit({
        savedSeq: seq,
        activeTurnId: null,
        resume: undefined,
        ends: [],
        display: [],
        raw: frames.map((text, i) => ({
          type: 'raw' as const,
          key: `frame-${seq}-${i}` as SourceKey,
          at: seq,
          label: 'vendor',
          frame: { text }
        }))
      })
    } finally {
      store.close()
    }
  }
  /** What a read of a fully covered history returns. */
  const expected = (
    count: number,
    types: readonly SharedEntry['type'][],
    before: number | undefined,
    raw: boolean
  ) => {
    const snapshot = base.view()
    const project = createSequencedProjection(() =>
      createSharedProjection(sessionId)
    )
    const matches = [...base.host.historyPages(snapshot, { raw: true })]
      .flatMap(entries => [...project.iterate({ ...snapshot, entries })])
      .filter(
        entry =>
          types.includes(entry.type) && deliversEntry(entry, { raw, types })
      )
    const older = matches.filter(entry => entry.seq! < (before ?? Infinity))
    return {
      entries: older.slice(-count),
      older: older.length > count,
      newer: older.length < matches.length
    }
  }
  return { ...base, tail, builds, cover, commit, expected }
}

test.each([
  false,
  true
])('a typed read past its coverage equals a fully covered one, page by page (raw: %s)', async raw => {
  const { cover, commit, expected, tail, view, builds } = typedFixture()
  const turn = (n: number) => [
    item(`user-${n}`, { type: 'message.user', text: `${n}`, steer: false }),
    item(`start-${n}`, { type: 'turn.started', turnId: `turn-${n}` }),
    item(`text-${n}`, {
      type: 'text.completed',
      text: 'answer',
      turnId: `turn-${n}`
    }),
    item(`notice-${n}`, { type: 'notice', message: `${n}` }),
    item(`end-${n}`, {
      type: 'turn.completed',
      turnId: `turn-${n}`,
      outcome: 'completed'
    })
  ]
  let next = 1
  const grow = async (turns: number) => {
    for (let i = 0; i < turns; i++, next++)
      await commit(next, turn(next), [`a-${next}`, `b-${next}`])
  }
  await grow(30)
  const covered = await cover()
  await grow(8)
  const built = builds.length
  expect(covered).toBeLessThan(rowEndSequence(view().historyRevision)!)
  for (const types of [
    ['message.user'],
    ['text.completed'],
    ['turn.started', 'turn.completed'],
    ['notice'],
    ['session.state', 'message.user'],
    ['raw'],
    ['raw', 'notice'],
    ['approval.requested']
  ] as const) {
    let before: number | undefined
    let pages = 0
    for (;;) {
      const page = await tail.readEntries(view(), 5, types, before, raw)
      expect(page).toEqual(expected(5, types, before, raw))
      if (!page!.older) break
      before = page!.entries[0]!.seq
      // A turn that ends between two pages moves the head, not the pages.
      if (pages++ === 0) await grow(1)
    }
  }
  expect(builds).toHaveLength(built)
})

test('a typed read past its coverage releases entries held across the bound in order', async () => {
  const { append, cover, expected, tail, view } = typedFixture()
  const types = ['text.completed', 'notice', 'approval.requested'] as const
  append('before', data(Array.from({ length: 128 }, (_, i) => message(i))))
  append(
    'hold',
    data([
      item('start', { type: 'turn.started', turnId: 'held' }),
      item('request', {
        type: 'approval.requested',
        turnId: 'held',
        approvalId: 'approval',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' },
          { id: 'cancel', origin: 'hyper', effect: 'cancel', scope: 'once' }
        ]
      }),
      item('end', {
        type: 'turn.completed',
        turnId: 'held',
        outcome: 'completed'
      }),
      item('held', { type: 'text.completed', text: 'held', turnId: 'later' })
    ])
  )
  const covered = await cover()
  append(
    'release',
    data([
      item('resolved', {
        type: 'approval.resolved',
        turnId: 'held',
        approvalId: 'approval',
        outcome: 'withdrawn'
      }),
      item('later', { type: 'notice', message: 'later' })
    ])
  )
  const page = await tail.readEntries(view(), 4, types, undefined, false)
  expect(page).toEqual(expected(4, types, undefined, false))
  expect(page!.entries.find(entry => entry.id === 'held')?.seq).toBeGreaterThan(
    covered
  )
})

test('a typed read past its coverage hides entries an unfinished build staged', async () => {
  const { append, cover, directory, expected, tail, view } = typedFixture()
  append('covered', data([item('one', { type: 'notice', message: 'one' })]))
  const covered = await cover()
  append('new', data([item('two', { type: 'notice', message: 'two' })]))
  const store = DurableSessionStore.open(directory)
  try {
    store
      .messageTailIndex()
      .at(releaseCoverageSlot)
      .stage(
        [],
        [0, 1].map(i => ({
          seq: covered + 1 + i,
          type: 'notice' as const,
          visible: true,
          mode: 'replay' as const,
          value: null,
          provider: null,
          checkpoint: 0
        }))
      )
  } finally {
    store.close()
  }
  for (const before of [undefined, covered + 1, covered])
    expect(
      await tail.readEntries(view(), 5, ['notice'], before, false)
    ).toEqual(expected(5, ['notice'], before, false))
})

test('a typed read decodes uncovered rows within its byte limit and otherwise waits for a build', async () => {
  const { append, cover, expected, host, tail, view } = typedFixture()
  const types = ['notice'] as const
  const notices = (id: string, from: number, size: number) =>
    append(
      id,
      data(
        [from, from + 1].map(i =>
          item(`notice-${i}`, { type: 'notice', message: 'x'.repeat(size) })
        )
      )
    )
  notices('covered', 0, 1000)
  await cover()
  notices('new', 2, 1000)
  const read = (limit?: number) =>
    tail.readEntries(view(), 10, types, undefined, false, limit)
  // One indexed range costs 512 KiB. The uncovered rows leave less than that.
  expect(await read(512 * 1024)).toEqual(expected(2, types, undefined, false))
  expect(await read(1024 * 1024)).toEqual(expected(10, types, undefined, false))

  notices('large', 4, 300_000)
  notices('later', 6, 1000)
  const pages = vi.spyOn(host, 'messageTailPages')
  onTestFinished(() => pages.mockRestore())
  expect(await read(256 * 1024)).toBeUndefined()
  pages.mockClear()
  // Polls neither decode the same rows again nor hold up the build.
  expect(await read(256 * 1024)).toBeUndefined()
  notices('last', 8, 1000)
  expect(await read(1024)).toBeUndefined()
  expect(pages).not.toHaveBeenCalled()
  expect(await read()).toEqual(expected(10, types, undefined, false))
  await cover()
  // Covered, the newest match is delivered whatever the limit is.
  expect((await read(1))!.entries.at(-1)?.id).toBe('notice-9')
})

/** Make keeper rows look copied from before keys were saved, in the same epoch. */
const dropRawKeys = (directory: string, savedKeys?: null) => {
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    const trigger = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE name = 'history_generation_history_update'"
      )
      .get()!['sql'] as string
    db.exec('DROP TRIGGER history_generation_history_update')
    for (const { position, value } of db
      .prepare("SELECT position, value FROM history WHERE source = 'keeper'")
      .all()) {
      const { rawKeys: _rawKeys, ...legacy } = decodeSavedValue(
        value as Uint8Array
      ) as Record<string, unknown>
      db.prepare('UPDATE history SET value = ? WHERE position = ?').run(
        encodeSavedValue(legacy),
        position!
      )
      db.prepare('DELETE FROM history_raw_slots WHERE position = ?').run(
        position!
      )
      if (savedKeys === null)
        db.prepare('INSERT INTO history_raw_slots VALUES (?, NULL)').run(
          position!
        )
    }
    db.exec(trigger)
  } finally {
    db.close()
  }
}

test.each([
  { size: 'small enough', bytes: 100 * 1024, served: true },
  { size: 'too large', bytes: 1024 * 1024, served: false }
])('a typed read decodes few legacy raw frames in one step when they are $size', async ({
  bytes,
  served
}) => {
  const { append, commit, cover, directory, expected, host, tail, view } =
    typedFixture()
  const types = ['notice'] as const
  append('covered', data([item('one', { type: 'notice', message: 'one' })]))
  await cover()
  for (let i = 1; i <= 60; i++) await commit(i, [], ['x'.repeat(bytes)])
  append('new', data([item('two', { type: 'notice', message: 'two' })]))
  dropRawKeys(directory)
  const steps: number[] = []
  const { messageTailPages } = host
  const pages = vi
    .spyOn(host, 'messageTailPages')
    .mockImplementation(function* (...args) {
      for (const page of messageTailPages(...args)) {
        steps.push(
          page.reduce((sum, row) => sum + (row.releaseBytes?.decoded ?? 0), 0)
        )
        yield page
      }
    })
  onTestFinished(() => pages.mockRestore())
  const read = () => tail.readEntries(view(), 5, types, undefined, false)
  const page = await read()
  // A step ends at the row that passes 128 KiB.
  expect(Math.max(...steps)).toBeLessThan(served ? 256 * 1024 : 8 * 1024)
  if (served) {
    expect(steps.length).toBeGreaterThanOrEqual(30)
    expect(page).toEqual(expected(5, types, undefined, false))
    return
  }
  expect(page).toBeUndefined()
  pages.mockClear()
  expect(await read()).toBeUndefined()
  expect(pages).not.toHaveBeenCalled()
  await cover()
  append('later', data([item('three', { type: 'notice', message: 'three' })]))
  // The build saved the keys, so the rows it covered need no raw frames.
  expect(await read()).toEqual(expected(5, types, undefined, false))
}, 240_000)

test.each([
  { slots: 'missing', row: undefined },
  { slots: 'empty', row: null }
])('a typed read counts the raw frames of an uncovered legacy row with $slots keys', async ({
  row: savedKeys
}) => {
  const { append, commit, cover, directory, expected, host, tail, view } =
    typedFixture()
  const types = ['notice'] as const
  append('covered', data([item('one', { type: 'notice', message: 'one' })]))
  await cover()
  await commit(1, [], ['x'.repeat(200 * 1024)])
  append('new', data([item('two', { type: 'notice', message: 'two' })]))
  dropRawKeys(directory, savedKeys)
  const read = (limit?: number) =>
    tail.readEntries(view(), 5, types, undefined, false, limit)
  const pages = vi.spyOn(host, 'messageTailPages')
  onTestFinished(() => pages.mockRestore())
  expect(await read(150 * 1024)).toBeUndefined()
  expect(pages).toHaveBeenCalled()
  const page = expected(5, types, undefined, false)
  expect(page.entries.map(entry => entry.id)).toEqual(['one', 'two'])
  expect(await read(4 * 1024 * 1024)).toEqual(page)
  expect(await read()).toEqual(page)
})

test('a typed raw read leaves an oversized uncovered source row to the build', async () => {
  const { append, commit, cover, expected, host, tail, view } = typedFixture()
  await commit(1, [], ['small'])
  await cover()
  await commit(2, [], ['appended'])
  await commit(3, [], ['x'.repeat(300 * 1024), 'beside it'])
  append('new', data([item('new', { type: 'notice', message: 'new' })]))
  const read = (
    types: readonly SharedEntry['type'][],
    before?: number,
    count = 1
  ) => tail.readEntries(view(), count, types, before, true)
  const pages = vi.spyOn(host, 'messageTailPages')
  onTestFinished(() => pages.mockRestore())
  expect(await read(['raw'])).toBeUndefined()
  expect(pages.mock.calls.some(([, , , raw]) => raw === true)).toBe(false)
  pages.mockClear()
  expect(await read(['raw'])).toBeUndefined()
  expect(pages).not.toHaveBeenCalled()
  expect(await read(['notice'])).toEqual(
    expected(1, ['notice'], undefined, true)
  )
  // An older page above the coverage that ends before the row needs none of it.
  const [oversized, beside] = expected(2, ['raw'], undefined, true).entries
  const older = expected(5, ['raw'], oversized!.seq, true)
  expect(older.entries).toHaveLength(2)
  expect(await read(['raw'], oversized!.seq, 5)).toEqual(older)
  expect(await read(['raw'], beside!.seq)).toBeUndefined()
  await cover()
  await commit(4, [], ['small again'])
  // The oversized row is covered now, so later small frames are served.
  expect(await read(['raw'])).toEqual(expected(1, ['raw'], undefined, true))
})

test('a typed read builds coverage for a long uncovered tail and declines one past the row limit', async () => {
  const { append, builds, cover, expected, tail, view } = typedFixture()
  const types = ['message.user'] as const
  const rows = (id: string, from: number, length: number) =>
    append(id, data(Array.from({ length }, (_, i) => message(from + i))))
  rows('covered', 0, 64)
  await cover()
  rows('short', 64, 512)
  const read = (before?: number) =>
    tail.readEntries(view(), 3, types, before, false)
  expect(await read()).toEqual(expected(3, types, undefined, false))
  await setImmediate()
  expect(builds).toHaveLength(1)

  rows('long', 576, 1)
  expect(await read()).toEqual(expected(3, types, undefined, false))
  await expect.poll(() => builds.length, { timeout: 10_000 }).toBe(2)
  expect(builds.map(note => /tailRows=(\d+)/.exec(note)?.[1])).toEqual([
    '64',
    '513'
  ])

  const edge = expected(1, types, undefined, false).entries[0]!.seq!
  rows('over', 577, 2100)
  expect(await read()).toBeUndefined()
  // Older pages inside the coverage do not depend on the tail.
  expect(await read(edge)).toEqual(expected(3, types, edge, false))
  await cover()
  expect(await read()).toEqual(expected(3, types, undefined, false))
})

test('typed coverage of an idle session advances on every run, with no extra commits, while another streams', async () => {
  const run = async (streaming: boolean) => {
    const { append, builds, cover, files, host, tail } = typedFixture()
    const other = 'streaming-session' as SessionId
    DurableSessionStore.create<JsonValue>(
      files.root(other),
      fixtureDefinition(other, incarnation, {}, { hash: '', tools: [] })
    ).close()
    append('idle', data(Array.from({ length: 1000 }, (_, i) => message(i))))
    append(
      'streaming',
      data([
        makeEntry(other, { type: 'notice', message: 'streaming' }, 'other', 1)
      ]),
      files.root(other)
    )
    const commits = { save: 0, stage: 0, saveOpen: 0 }
    const { save, stage, saveOpen } = MessageTailStore.prototype
    const count = (store: MessageTailStore, kind: keyof typeof commits) => {
      if (store.slot === releaseCoverageSlot) commits[kind]++
    }
    const pages = vi.spyOn(host, 'messageTailPages')
    const spies = [
      pages,
      vi.spyOn(MessageTailStore.prototype, 'save').mockImplementation(function (
        this: MessageTailStore,
        ...args
      ) {
        count(this, 'save')
        return save.apply(this, args)
      }),
      vi
        .spyOn(MessageTailStore.prototype, 'stage')
        .mockImplementation(function (this: MessageTailStore, ...args) {
          count(this, 'stage')
          stage.apply(this, args)
        }),
      vi
        .spyOn(MessageTailStore.prototype, 'saveOpen')
        .mockImplementation(function (this: MessageTailStore, ...args) {
          count(this, 'saveOpen')
          saveOpen.apply(this, args)
        })
    ]
    let going = streaming
    const stream = (async () => {
      while (going) {
        tail.committed(other)
        // Well under the time a checkpoint takes to encode.
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    })()
    try {
      await cover()
      const starts = pages.mock.calls
        .filter(
          ([, , , raw, options]) =>
            raw === 'prepare-slots' && options?.parts === true
        )
        .map(([, from]) => from)
      return { starts, commits, builds: builds.length }
    } finally {
      going = false
      await stream
      for (const spy of spies) spy.mockRestore()
    }
  }
  const alone = await run(false)
  const beside = await run(true)
  expect(alone.builds).toBe(1)
  expect(beside.builds).toBeGreaterThan(1)
  expect(new Set(beside.starts).size).toBe(beside.starts.length)
  expect(beside.commits).toEqual(alone.commits)
})

test('typed coverage gives way to other sessions inside a long approval hold', async () => {
  const { append, cover, files, host, tail } = typedFixture()
  const other = 'streaming-session' as SessionId
  DurableSessionStore.create<JsonValue>(
    files.root(other),
    fixtureDefinition(other, incarnation, {}, { hash: '', tools: [] })
  ).close()
  append(
    'hold',
    data([
      ...Array.from({ length: pageRows }, (_, i) => message(i)),
      item('start', { type: 'turn.started', turnId: 'held' }),
      item('request', {
        type: 'approval.requested',
        turnId: 'held',
        approvalId: 'approval',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
        ]
      }),
      item('end', {
        type: 'turn.completed',
        turnId: 'held',
        outcome: 'completed'
      }),
      ...Array.from({ length: 3000 }, (_, i) => message(pageRows + i))
    ])
  )
  // Rows each run folds, and whether the other session got its turn after it.
  const runs: number[] = []
  let served = 0
  const { historySnapshot, messageTailPages } = host
  const snapshots = vi.spyOn(host, 'historySnapshot').mockImplementation(id => {
    if (id === other && runs.length > 0) served++
    return historySnapshot(id)
  })
  const pages = vi
    .spyOn(host, 'messageTailPages')
    .mockImplementation(function* (...args) {
      const build = args[3] === 'prepare-slots' && args[4]?.parts === true
      const run = build ? runs.push(0) - 1 : undefined
      for (const page of messageTailPages(...args)) {
        if (run !== undefined) runs[run]! += page.length
        yield page
      }
    })
  onTestFinished(() => {
    snapshots.mockRestore()
    pages.mockRestore()
  })
  let going = true
  const stream = (async () => {
    while (going) {
      tail.committed(other)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  })()
  const covered = cover()
  try {
    await expect.poll(() => runs.length, { timeout: 10_000 }).toBeGreaterThan(3)
  } finally {
    going = false
    await stream
  }
  const beside = runs.slice(0, 4)
  expect(served).toBeGreaterThanOrEqual(3)
  expect(Math.max(...beside.slice(0, 3))).toBeLessThan(600)
  // Without the other session's load, the next try folds the whole hold.
  await covered
  expect(runs.at(-1)).toBeGreaterThan(2900)
})

test('typed coverage waits while its own session streams', async () => {
  const { append, builds, cover, tail } = typedFixture()
  append('rows', data(Array.from({ length: 1000 }, (_, i) => message(i))))
  tail.committed(sessionId)
  const covered = cover()
  for (let i = 0; i < 20; i++) {
    tail.committed(sessionId)
    await setImmediate()
  }
  expect(builds).toEqual([])
  await covered
  expect(builds).toHaveLength(1)
})

test('first packed writes yield to queued reads, sends and commits between stores', async () => {
  const { append, files, host, view } = fixture()
  const second = 'second-schema-session' as SessionId
  DurableSessionStore.create<JsonValue>(
    files.root(second),
    fixtureDefinition(second, incarnation, {}, { hash: '', tools: [] })
  ).close()
  append(
    'first',
    data([item('schema-first', { type: 'notice', message: 'first' })])
  )
  append(
    'second',
    data([
      makeEntry(
        second,
        { type: 'notice', message: 'second' },
        'schema-second',
        1
      )
    ]),
    files.root(second)
  )

  const first = view()
  const other = host.historySnapshot(second)
  const firstPark = Promise.withResolvers<void>()
  const afterOrdinary = Promise.withResolvers<void>()
  let attempts = 0
  const tail = createMessageTail(
    host,
    undefined,
    undefined,
    () => {},
    (note, id) => {
      if (id !== sessionId || !note.startsWith('typed-release-coverage build '))
        return
      if (++attempts === 1) firstPark.resolve()
      if (attempts === 2) afterOrdinary.resolve()
    }
  )
  const admitted = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  const releaseSend = Promise.withResolvers<void>()
  const releaseCommit = Promise.withResolvers<void>()
  const secondWrite = Promise.withResolvers<void>()
  const order: string[] = []
  const clear = vi.spyOn(MessageTailStore.prototype, 'beginClear')
  const initialize = MessageTailStore.prototype.initializePackedSchema
  const schema = vi
    .spyOn(MessageTailStore.prototype, 'initializePackedSchema')
    .mockImplementation(function (this: MessageTailStore, beforeWrite) {
      const result = initialize.call(this, beforeWrite)
      if (result === undefined) return result
      if (order.length === 0) {
        order.push('first schema commit')
        void setImmediate().then(() => {
          const endRead = tail.foreground(sessionId)
          const endSend = tail.foregroundSend()
          const endCommit = tail.foreground(sessionId)
          admitted.resolve()
          void releaseRead.promise.then(() => {
            order.push('read')
            endRead()
          })
          void releaseSend.promise.then(() => {
            order.push('send')
            endSend()
          })
          void releaseCommit.promise.then(() => {
            append(
              'durable',
              data([item('durable', { type: 'notice', message: 'saved' })])
            )
            tail.committed(sessionId)
            order.push('commit')
            endCommit()
          })
        })
      } else {
        order.push('second schema commit')
        secondWrite.resolve()
      }
      return result
    })

  try {
    tail.requestReleases(first)
    tail.requestReleases(other)
    expect(
      await tail.readEntries(other, 1, ['notice'], undefined, false)
    ).toBeUndefined()
    expect(order).toEqual([])
    await admitted.promise
    await firstPark.promise
    releaseRead.resolve()
    releaseCommit.resolve()
    await afterOrdinary.promise
    expect(order).toEqual(['first schema commit', 'read', 'commit'])
    expect(clear).not.toHaveBeenCalled()
    releaseSend.resolve()
    await secondWrite.promise
    expect(order).toEqual([
      'first schema commit',
      'read',
      'commit',
      'send',
      'second schema commit'
    ])
  } finally {
    releaseRead.resolve()
    releaseSend.resolve()
    releaseCommit.resolve()
    await tail.close()
    clear.mockRestore()
    schema.mockRestore()
  }
})

test('legacy release retirement yields and parks for foreground work between commits', async () => {
  const { append, directory, reader, view } = fixture()
  append(
    'retirement',
    data([item('retirement', { type: 'notice', message: 'saved' })])
  )
  const snapshot = view()
  const store = DurableSessionStore.open(directory)
  try {
    const tail = store.messageTailIndex()
    const old = tail.inMain().releases()
    const packed = tail.at(releaseCoverageSlot)
    packed.initializePackedSchema(() => {})
    old.ensure()
    const publication = {
      epoch: snapshot.epoch,
      through: rowEndSequence(snapshot.historyRevision)!,
      entries: Array.from({ length: 64 }, (_, i) => ({
        seq: entrySequence(1, i)!,
        type: 'notice' as const,
        visible: true,
        mode: 'replay' as const,
        value: null,
        provider: null
      }))
    }
    old.publish(publication)
    packed.releases().publish({ ...publication, entries: [] })
  } finally {
    store.close()
  }

  const admitted = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  let release: (() => void) | undefined
  const batches: string[] = []
  const tail = reader(undefined, note => {
    if (!note.startsWith('typed-release-coverage retirement ')) return
    batches.push(note)
    if (batches.length === 1) {
      void setImmediate().then(() => {
        release = tail.foregroundSend()
        admitted.resolve()
      })
    } else resumed.resolve()
  })
  const retire = MessageTailStore.prototype.retireLegacyReleases
  const timed = vi
    .spyOn(MessageTailStore.prototype, 'retireLegacyReleases')
    .mockImplementation(function (this: MessageTailStore, beforeWrite) {
      let time = 0
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
        time += 15
        return time
      })
      try {
        return retire.call(this, beforeWrite)
      } finally {
        clock.mockRestore()
      }
    })
  try {
    tail.requestReleases(snapshot)
    await admitted.promise
    await setImmediate()
    await setImmediate()
    expect(batches).toHaveLength(1)
    expect(batches[0]).toMatch(
      /chunks=1 sqlMs=\d+\.\d sqlCpuMs=\d+\.\d commitMs=\d+\.\d$/u
    )
    release?.()
    release = undefined
    await resumed.promise
  } finally {
    release?.()
    await tail.close()
    timed.mockRestore()
  }
})

test.each([
  'same process',
  'new process'
])('typed coverage stopped before its checkpoint reuses written payloads in the $0', async process => {
  const { append, reader, view, host } = fixture()
  // Past the replay limit, each notice is saved as its own payload.
  for (let i = 0; i < 40; i++)
    append(
      `large-${i}`,
      data([
        item(`large-${i}`, {
          type: 'notice',
          message: `${i}`.padEnd(200 * 1024, 'x')
        })
      ])
    )
  const canonical = createSequencedProjection(() =>
    createSharedProjection(sessionId)
  )
  const complete = Promise.withResolvers<void>()
  const start = () =>
    reader(undefined, message => {
      if (message.includes('state=complete')) complete.resolve()
      if (message.startsWith('Could not')) complete.reject(new Error(message))
    })
  let tail = start()
  const stopped = Promise.withResolvers<void>()
  const written: string[] = []
  const early: number[] = []
  const stage = MessageTailStore.prototype.stageReleasePayloads
  const payloads = vi
    .spyOn(MessageTailStore.prototype, 'stageReleasePayloads')
    .mockImplementation(function (this: MessageTailStore, parts) {
      stage.call(this, parts)
      for (const { seq, offset } of parts) written.push(`${seq}/${offset}`)
      if (written.length >= 12 && early.length === 0) {
        early.push(written.length)
        append('later', data([message(1)]))
        tail.committed(sessionId)
        stopped.resolve()
      }
    })
  const rows = vi.spyOn(MessageTailStore.prototype, 'stage')
  try {
    tail.requestReleases(view())
    await stopped.promise
    if (process === 'new process') {
      await tail.close()
      tail = start()
      tail.requestReleases(view())
    }
    await complete.promise
    const repeated = written.length - new Set(written).size
    if (process === 'same process') expect(repeated).toBe(0)
    else expect(repeated).toBe(early[0])
    expect(rows.mock.calls.filter(call => call[1]?.length)).toEqual([])

    const snapshot = view()
    const expected = [...host.historyPages(snapshot)]
      .flatMap(page => [...canonical.iterate({ ...snapshot, entries: page })])
      .filter(entry => entry.type === 'notice')
    expect(expected).toHaveLength(40)
    expect(
      await tail.readEntries(snapshot, 100, ['notice'], undefined, false)
    ).toEqual({ entries: expected, older: false, newer: false })
  } finally {
    payloads.mockRestore()
    rows.mockRestore()
    await tail.close()
  }
})

test('typed coverage resumes a burst of released payloads larger than it holds in memory', async () => {
  const { append, reader, view, host } = fixture()
  const count = 6000
  append(
    'hold',
    data([
      item('start-hold', { type: 'turn.started', turnId: 'turn' }),
      item('hold-request', {
        type: 'approval.requested',
        turnId: 'turn',
        approvalId: 'hold',
        subject: { kind: 'command', command: 'pwd' },
        choices: [
          { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' }
        ]
      }),
      item('hold-end', {
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'completed'
      }),
      ...Array.from({ length: count }, (_, i) =>
        item(`held-${i}`, {
          type: 'notice',
          message: `${i}`.padEnd(512, 'x')
        })
      )
    ])
  )
  append(
    'release',
    data([
      item('release', {
        type: 'approval.resolved',
        turnId: 'turn',
        approvalId: 'hold',
        outcome: 'withdrawn'
      })
    ])
  )
  const complete = Promise.withResolvers<void>()
  const tail = reader(undefined, message => {
    if (message.includes('state=complete')) complete.resolve()
    if (message.startsWith('Could not')) complete.reject(new Error(message))
  })
  const written: string[] = []
  let spilled = 0
  let parked = 0
  const stagePayloads = MessageTailStore.prototype.stageReleasePayloads
  const payloads = vi
    .spyOn(MessageTailStore.prototype, 'stageReleasePayloads')
    .mockImplementation(function (this: MessageTailStore, parts) {
      stagePayloads.call(this, parts)
      for (const { seq, offset } of parts) written.push(`${seq}/${offset}`)
      // Stop once after entries had to be written early.
      if (spilled > 0 && parked === 0) {
        parked = written.length
        append('later', data([message(1)]))
        tail.committed(sessionId)
      }
    })
  const stage = MessageTailStore.prototype.stage
  const rows = vi
    .spyOn(MessageTailStore.prototype, 'stage')
    .mockImplementation(function (
      this: MessageTailStore,
      messages,
      releases = []
    ) {
      stage.call(this, messages, releases)
      if (releases.length > 0) spilled++
    })
  const lookups = vi.spyOn(MessageTailReleases.prototype, 'payloadSizes')
  try {
    tail.requestReleases(view())
    await complete.promise
    expect(parked).toBeGreaterThan(3000)
    expect(new Set(written).size).toBe(written.length)
    expect(lookups.mock.calls.length).toBeGreaterThan(parked / 128 - 1)
    for (const { value } of lookups.mock.results)
      expect(value.length).toBeLessThanOrEqual(128)

    const snapshot = view()
    const canonical = createSequencedProjection(() =>
      createSharedProjection(sessionId)
    )
    const expected = [...host.historyPages(snapshot)]
      .flatMap(page => [...canonical.iterate({ ...snapshot, entries: page })])
      .filter(entry => entry.type === 'notice')
    expect(expected).toHaveLength(count)
    const actual: unknown[] = []
    let before: number | undefined
    do {
      const part = await tail.readEntries(
        snapshot,
        2000,
        ['notice'],
        before,
        false
      )
      actual.unshift(...part!.entries)
      before = part!.older ? part!.entries[0]!.seq : undefined
    } while (before !== undefined)
    expect(actual).toEqual(expected)
  } finally {
    payloads.mockRestore()
    rows.mockRestore()
    lookups.mockRestore()
    await tail.close()
  }
})

test('typed coverage finishes a partly written payload after publishing the rows before it', async () => {
  const { append, reader, view, host } = fixture()
  // One row short of a stable page, so nothing past row 0 can be saved yet.
  for (let i = 1; i < pageRows - 1; i++) append(`row-${i}`, data([message(i)]))
  append(
    'large',
    data([item('large', { type: 'notice', message: 'x'.repeat(700 * 1024) })])
  )
  expect(view().historyRevision).toBe(pageRows - 1)
  const complete = Promise.withResolvers<void>()
  const tail = reader(undefined, message => {
    if (message.includes('state=complete')) complete.resolve()
    if (message.startsWith('Could not')) complete.reject(new Error(message))
  })
  const calls: string[] = []
  let parked = false
  const stagePayloads = MessageTailStore.prototype.stageReleasePayloads
  const payloads = vi
    .spyOn(MessageTailStore.prototype, 'stageReleasePayloads')
    .mockImplementation(function (this: MessageTailStore, parts) {
      stagePayloads.call(this, parts)
      const large = parts.filter(part => part.size > releasePayloadChunk)
      calls.push(...large.map(part => `payload ${part.offset}`))
      if (large.length > 0 && !parked) {
        parked = true
        append('completes-page', data([message(pageRows)]))
        tail.committed(sessionId)
      }
    })
  const save = MessageTailStore.prototype.save
  const saves = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, head, ...rest) {
      if (this.slot === releaseCoverageSlot) calls.push(`save ${head.cursor}`)
      return save.call(this, head, ...rest)
    })
  try {
    tail.requestReleases(view())
    await complete.promise
    // The retry published earlier rows before it came back to the payload.
    const resumed = calls.indexOf(`payload ${releasePayloadChunk}`)
    const published = calls
      .slice(calls.indexOf('payload 0'), resumed)
      .filter(call => call.startsWith('save'))
    expect(published).not.toEqual([])
    expect(calls.filter(call => call === 'payload 0')).toHaveLength(1)

    const snapshot = view()
    const canonical = createSequencedProjection(() =>
      createSharedProjection(sessionId)
    )
    const expected = [...host.historyPages(snapshot)]
      .flatMap(page => [...canonical.iterate({ ...snapshot, entries: page })])
      .filter(entry => entry.type === 'notice')
    expect(expected).toHaveLength(1)
    expect(
      await tail.readEntries(snapshot, 10, ['notice'], undefined, false)
    ).toEqual({ entries: expected, older: false, newer: false })
  } finally {
    payloads.mockRestore()
    saves.mockRestore()
    await tail.close()
  }
})

test('typed coverage finishes two partly written payloads left by separate stops', async () => {
  const { append, reader, view, host } = fixture()
  const large = (id: string, kilobytes: number) =>
    append(
      id,
      data([
        item(id, { type: 'notice', message: id.padEnd(kilobytes * 1024, 'x') })
      ])
    )
  for (let row = 1; row < pageRows; row++)
    if (row === 20) large('early', 200)
    else if (row === pageRows - 1) large('late', 700)
    else append(`row-${row}`, data([message(row)]))
  const complete = Promise.withResolvers<void>()
  const tail = reader(undefined, message => {
    if (message.includes('state=complete')) complete.resolve()
    if (message.startsWith('Could not')) complete.reject(new Error(message))
  })
  const calls: string[] = []
  let stops = 0
  const stop = () => {
    append(`stop-${++stops}`, data([message(pageRows + stops)]))
    tail.committed(sessionId)
  }
  const stagePayloads = MessageTailStore.prototype.stageReleasePayloads
  const payloads = vi
    .spyOn(MessageTailStore.prototype, 'stageReleasePayloads')
    .mockImplementation(function (this: MessageTailStore, parts) {
      stagePayloads.call(this, parts)
      for (const { seq, offset, size } of parts) {
        if (size <= releasePayloadChunk) continue
        const row = Math.floor(seq / sequenceStride)
        calls.push(`${row}/${offset / releasePayloadChunk}`)
        // The first build stops in the late payload, the third in the early one.
        if (offset === 0 && stops === (row === 20 ? 2 : 0)) stop()
      }
    })
  const save = MessageTailStore.prototype.save
  const saves = vi
    .spyOn(MessageTailStore.prototype, 'save')
    .mockImplementation(function (this: MessageTailStore, head, ...rest) {
      const result = save.call(this, head, ...rest)
      // The second build stops at a save that is not a replay point. The next
      // one then stores the early entry, which the first left to replay.
      if (this.slot === releaseCoverageSlot && head.cursor > 0 && stops === 1) {
        expect(head.cursor).toBeLessThan(20)
        stop()
      }
      return result
    })
  try {
    tail.requestReleases(view())
    await complete.promise
    expect(stops).toBe(3)
    expect(calls.slice(0, 2)).toEqual([`${pageRows - 1}/0`, '20/0'])
    expect(new Set(calls).size).toBe(calls.length)

    const snapshot = view()
    const canonical = createSequencedProjection(() =>
      createSharedProjection(sessionId)
    )
    const expected = [...host.historyPages(snapshot)]
      .flatMap(page => [...canonical.iterate({ ...snapshot, entries: page })])
      .filter(entry => entry.type === 'notice')
    expect(expected).toHaveLength(2)
    expect(
      await tail.readEntries(snapshot, 10, ['notice'], undefined, false)
    ).toEqual({ entries: expected, older: false, newer: false })
  } finally {
    payloads.mockRestore()
    saves.mockRestore()
    await tail.close()
  }
})

test.each([
  { incomplete: 8, reused: true },
  { incomplete: 9, reused: false }
])('typed coverage with $incomplete partly written payloads reuses them: $reused', async ({
  incomplete,
  reused
}) => {
  const { append, reader, view, host } = fixture()
  for (let i = 0; i < 40; i++)
    append(
      `large-${i}`,
      data([
        item(`large-${i}`, {
          type: 'notice',
          message: `${i}`.padEnd(100 * 1024, 'x')
        })
      ])
    )
  const complete = Promise.withResolvers<void>()
  const tail = reader(undefined, message => {
    if (message.includes('state=complete')) complete.resolve()
    if (message.startsWith('Could not')) complete.reject(new Error(message))
  })
  const written: string[] = []
  let marked = 0
  const stagePayloads = MessageTailStore.prototype.stageReleasePayloads
  const payloads = vi
    .spyOn(MessageTailStore.prototype, 'stageReleasePayloads')
    .mockImplementation(function (this: MessageTailStore, parts) {
      stagePayloads.call(this, parts)
      for (const part of parts) {
        written.push(`${part.seq}/${part.offset}`)
        // Ordinary stops leave at most a few of these, so make whole payloads
        // look unfinished. The next build finds nothing left to add to them.
        if (marked === incomplete) continue
        marked++
        part.size++
        if (marked === incomplete) {
          append('later', data([message(1)]))
          tail.committed(sessionId)
        }
      }
    })
  try {
    tail.requestReleases(view())
    await complete.promise
    expect(marked).toBe(incomplete)
    const repeated = written.length - new Set(written).size
    expect(repeated).toBe(reused ? 0 : incomplete)

    const snapshot = view()
    const canonical = createSequencedProjection(() =>
      createSharedProjection(sessionId)
    )
    const expected = [...host.historyPages(snapshot)]
      .flatMap(page => [...canonical.iterate({ ...snapshot, entries: page })])
      .filter(entry => entry.type === 'notice')
    expect(expected).toHaveLength(40)
    expect(
      await tail.readEntries(snapshot, 100, ['notice'], undefined, false)
    ).toEqual({ entries: expected, older: false, newer: false })
  } finally {
    payloads.mockRestore()
    await tail.close()
  }
})

test('an index build is counted in the window it ran in', async () => {
  const { append, host, view } = fixture()
  append('seed', data(Array.from({ length: 80 }, (_, i) => message(i))))
  const lines: string[] = []
  const background = createBackgroundWork({ report: line => lines.push(line) })
  const tail = createMessageTail(
    host,
    undefined,
    undefined,
    () => {},
    () => {},
    undefined,
    undefined,
    undefined,
    background
  )
  await tail.read(view(), 5, {})
  // Closing reports the last partial window, with the build in it.
  await tail.close()
  expect(lines.join('\n')).toMatch(
    /index\(finished=[1-9]\d* wallMs=[\d.]+ cpuMs=[\d.]+ rows=[1-9]\d* bytes=[1-9]\d* /
  )
})

test('closing cancels every saver still mid-encode, not only the latest one', async () => {
  const { append, cover, files, tail } = typedFixture()
  const other = 'resting-other' as SessionId
  DurableSessionStore.create<JsonValue>(
    files.root(other),
    fixtureDefinition(other, incarnation, {}, { hash: '', tools: [] })
  ).close()
  const rows = Array.from({ length: 1_100 }, (_, i) => message(i))
  append('seed', data(rows))
  append('other', data(rows), files.root(other))
  // The session's own typed build rests inside its encode and gives up its turn.
  // The other session's build runs in that rest and also stops in its encode,
  // waiting on a worker reply that only its saver's close ends. Close must end
  // both, not only the saver that was created last.
  const encodingOther = Promise.withResolvers<void>()
  const releaseOwn = Promise.withResolvers<never>()
  const releaseOther = Promise.withResolvers<never>()
  const closed: string[] = []
  const wrappers: ((
    saver: ReturnType<typeof tailSave.createMessageTailSaver>
  ) => ReturnType<typeof tailSave.createMessageTailSaver>)[] = [
    saver => ({
      ...saver,
      async encode(_message: unknown, pause: () => Promise<void>) {
        // Enough CPU that the pacer owes a rest; the rest gives the turn away.
        const until = performance.now() + 300
        for (;;) {
          if (performance.now() >= until) break
        }
        void pause().catch(() => {})
        tail.firstUse(other)
        await encodingOther.promise
        return releaseOwn.promise
      },
      async close() {
        closed.push('own')
        releaseOwn.reject(new Error('cancelled'))
        await saver.close()
      }
    }),
    saver => ({
      ...saver,
      async encode() {
        encodingOther.resolve()
        return releaseOther.promise
      },
      async close() {
        closed.push('other')
        releaseOther.reject(new Error('cancelled'))
        await saver.close()
      }
    })
  ]
  const create = tailSave.createMessageTailSaver
  const spy = vi
    .spyOn(tailSave, 'createMessageTailSaver')
    .mockImplementation(() => {
      const wrap = wrappers.shift()
      const saver = create()
      return wrap === undefined ? saver : wrap(saver)
    })
  onTestFinished(() => spy.mockRestore())
  void cover().catch(() => {})
  await encodingOther.promise
  expect(closed).toEqual([])
  await tail.close()
  // Each saver is closed at least once, and both closed.
  expect([...new Set(closed)].sort()).toEqual(['other', 'own'])
})

test('closing between a release payload and its decoder starts no saver', async () => {
  const { append, directory, host, reader, view } = fixture()
  // Serialized past 16 KB, so reading it builds a decoder.
  const notice = item('large-notice', {
    type: 'notice',
    message: 'x'.repeat(20_000)
  })
  append('large', data([notice]))
  const snapshot = view()
  const seed = reader()
  await seed.read(snapshot, 1, {})
  await seed.close()
  const entry = { ...notice, seq: entrySequence(1, 0)! }
  const bytes = serialize(entry)
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    const release = new MessageTailReleases(db, 'message_tail_')
    release.ensure()
    release.stagePayload(entry.seq, 0, bytes)
    release.publish({
      epoch: snapshot.epoch,
      through: rowEndSequence(snapshot.historyRevision)!,
      entries: [
        {
          seq: entry.seq,
          type: 'notice',
          visible: true,
          mode: 'payload',
          value: serialize(bytes.byteLength),
          provider: null
        }
      ]
    })
  } finally {
    db.close()
  }
  host.withRecent(sessionId, store => {
    store.messageTailIndex()
    const derived = new DatabaseSync(join(directory, derivedFileName))
    derived
      .prepare('UPDATE message_tail_head SET value = ? WHERE id = 1')
      .run(Buffer.from([0]))
    derived.close()
  })
  const tail = reader()
  // The payload is whole when it is handed back; hold the read there, before
  // its decoder is built.
  const original = MessageTailReleases.prototype.payload
  const payloadRead = Promise.withResolvers<void>()
  const payloadHeld = Promise.withResolvers<void>()
  const payload = vi
    .spyOn(MessageTailReleases.prototype, 'payload')
    .mockImplementation(async function (this: MessageTailReleases, ...args) {
      const whole = await original.apply(this, args)
      payloadRead.resolve()
      await payloadHeld.promise
      return whole
    })
  onTestFinished(() => payload.mockRestore())
  const created = vi.spyOn(tailSave, 'createMessageTailSaver')
  onTestFinished(() => created.mockRestore())
  const reading = tail.readEntries(snapshot, 1, ['notice'], undefined, false)
  reading.catch(() => {})
  await payloadRead.promise
  const before = created.mock.calls.length
  await tail.close()
  payloadHeld.resolve()
  await expect(reading).rejects.toThrow('closed')
  // No decoder was built after close, so no worker is left for close to miss.
  expect(created.mock.calls.length).toBe(before)
})
