import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { expect, onTestFinished, test, vi } from 'vitest'
import { stopOpenTool } from '../../conversation/history.js'
import { createSharedProjection, makeEntry } from '../../events/projection.js'
import { recentPart } from '../../events/recent.js'
import type { SharedEntry } from '../../events/schema.js'
import { deliversEntry } from '../../events/typed-read.js'
import type { JsonValue } from '../../events/values.js'
import { createSessionFiles } from '../../host/files/session-files.js'
import { pageRows } from '../../host/files/session-history.js'
import * as keeperHost from '../../host/host.js'
import {
  MessageTailStore,
  UnreadableMessageTail
} from '../../host/message-tail-store.js'
import { DurableSessionStore } from '../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { createMessageTail } from '../message-tail.js'

const item = (id: string, event: object) => makeEntry(sessionId, event, id, 1)
const data = (entries: readonly ReturnType<typeof item>[]): JsonValue[] =>
  JSON.parse(JSON.stringify(entries)) as JsonValue[]
const message = (i: number) =>
  i % 2 === 0
    ? item(`m${i}`, { type: 'message.user', text: 'question', steer: false })
    : item(`m${i}`, { type: 'text.completed', text: 'answer', turnId: 'turn' })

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
  const host = keeperHost.createKeeperHost({
    directory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    nodeBinary: process.execPath,
    providers: []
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
  const reader = (assertOpen = () => {}) =>
    createMessageTail(host, undefined, undefined, assertOpen, () => {})
  const state = () =>
    host.withRecent(sessionId, store => store.messageTailIndex().head())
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
    state,
    view,
    full
  }
}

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
  let interrupted = false
  const seen = setImmediate().then(() => {
    interrupted = true
    return state()?.cursor
  })
  const first = reader(() => {
    if (interrupted) throw new Error('host closed')
  }).read(view(), 5, {})
  await expect(first).rejects.toThrow('host closed')
  await expect(seen).resolves.toBe(pageRows)
  expect(state()?.cursor).toBe(pageRows)

  const expected = recentPart(full(), 5, {})
  const walk = vi.spyOn(host, 'messageTailPages')
  const resumed = reader()
  try {
    expect(await resumed.read(view(), 5, {})).toEqual(expected)
    expect(walk.mock.calls[0]?.[1]).toBe(pageRows)
    const saved = state()?.cursor ?? 0
    expect(saved).toBeGreaterThan(pageRows)
    walk.mockClear()
    expect(await resumed.read(view(), 5, {})).toEqual(expected)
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
  expect(await tail.read(held, 5, {})).toEqual(expected)
  expect(state()?.cursor).toBe(pageRows)
  expect(state()?.checkpoint.order.pending).toEqual([])
  const db = new DatabaseSync(join(directory, 'session.sqlite'), {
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
    expect(await tail.read(view(), 5, {})).toEqual(expected)
    expect(walk.mock.calls[0]?.[1]).toBe(held.historyRevision)
  } finally {
    walk.mockRestore()
  }

  // A fresh reader resumes at the durable boundary if an append releases the hold.
  const resumed = reader()
  expect(await resumed.read(view(), 5, {})).toEqual(expected)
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
  expect(await resumed.read(released, 5, {})).toEqual(
    recentPart(
      full().filter(entry => deliversEntry(entry, {})),
      5,
      {}
    )
  )
})

test('a first message read uses the recent reader and starts tail preparation in the background', async () => {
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
  const recentSection = DurableSessionStore.prototype.recentSection
  let usedRecentBeforePreparation = false
  const recent = vi
    .spyOn(DurableSessionStore.prototype, 'recentSection')
    .mockImplementation(function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      if (indexed() === undefined) usedRecentBeforePreparation = true
      return recentSection.apply(this, args)
    })
  try {
    expect(indexed()).toBeUndefined()
    const entries: SharedEntry[] = []
    const { older, newer } = await manager.read(
      { sessionId, messages: 5 },
      entry => {
        entries.push(entry)
      }
    )
    expect({ entries, older, newer }).toEqual(recentPart(full(), 5, {}))
    expect(usedRecentBeforePreparation).toBe(true)
    await vi.waitFor(() => expect(indexed()?.messages).toBe(600))
  } finally {
    recent.mockRestore()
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
    const entries: SharedEntry[] = []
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

test('an unreadable checkpoint falls back to the full feed and rebuilds the index', async () => {
  const { directory, append, host, full, view } = fixture()
  append('legacy', data(Array.from({ length: 600 }, (_, i) => message(i))))
  const root = join(directory, '..', '..')
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  const input = { sessionId, messages: 80 }
  const read = async () => {
    const entries: SharedEntry[] = []
    const { older, newer } = await manager.read(input, entry => {
      entries.push(entry)
    })
    return { entries, older, newer }
  }
  try {
    const expected = recentPart(full(), 80, {})
    expect(await read()).toEqual(expected)
    const snapshot = view()
    await vi.waitFor(() =>
      expect(
        host.withRecent(sessionId, store =>
          store.messageTailIndex().open(snapshot.version)
        )
      ).toBeDefined()
    )
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      expect(
        db
          .prepare(
            "UPDATE message_tail_checkpoint SET value = X'00' WHERE cursor = 512"
          )
          .run().changes
      ).toBe(1)
    } finally {
      db.close()
    }
    expect(await read()).toEqual(expected)
    await vi.waitFor(() => {
      const checkpoint = host.withRecent(sessionId, store =>
        store.messageTailIndex().checkpointBefore(520)
      )
      expect(checkpoint?.cursor).toBe(512)
    })
    expect(await read()).toEqual(expected)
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
      { types: [] as readonly SharedEntry['type'][] }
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
        expect(await tail.read(view(), 5, input)).toEqual(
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
      expect(await tail.read(view(), 5, direction)).toEqual(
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
        withRecent() {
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
    const entries: SharedEntry[] = []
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
