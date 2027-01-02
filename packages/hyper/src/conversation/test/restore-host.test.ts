import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serialize } from 'node:v8'
import { expect, test, vi } from 'vitest'
import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import type { JsonValue, ProviderId, SessionId } from '../../events/values.js'
import { emptyMessageQueue } from '../../host/message-queue.js'
import {
  DurableSessionStore,
  type HistoryEntry,
  type HistorySummary,
  type ReplacementPlan,
  type SessionDefinition
} from '../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { historyChange, projectHistory } from '../history.js'
import { planRestore, type RestoreHost, restoreTo } from '../restore.js'
import { summarize } from '../summarize.js'
import { handoff, switchSession } from '../switch.js'
import { TurnIndex } from '../turn-index.js'
import { extendTurnIndex } from '../turn-index-cache.js'
import { readTurns } from '../turns.js'
import { entry, reassignedLateSteer, turns } from './history-fixture.js'
import { savedCompactions } from './turn-index-fake-host.js'

const sessionId = 'session-1' as SessionId
const source = 'source' as Incarnation
const candidate = 'candidate' as Incarnation
const definition: SessionDefinition = {
  sessionId,
  providerId: 'fake' as ProviderId,
  incarnation: source,
  settings: {},
  declaredTools: { hash: 'none', tools: [] },

  bodyVersion: 1
}
const input = {
  sessionId,
  commandId: 'restore-once',
  at: { turnId: TurnId.nth(2) }
}

const fakeHost = (
  nativeFork: boolean,
  batches = [turns(['Keep me', 'Drop me'])]
) => {
  const table = new Map<number, unknown>()
  const history: HistoryEntry<JsonValue>[] = batches.map((events, index) => ({
    type: 'batch',
    cursor: { entry: index + 1, eventIndex: null },
    incarnation: source,
    definition,
    resume: { vendorSessionId: 'original' },
    batch: {
      savedSeq: index + 1,
      activeTurnId: null,
      display: events.map(event => ({
        type: 'event',
        key: event.id as SourceKey,
        event
      })),
      raw: [],
      ends: [],
      resume: undefined
    }
  }))
  const restoreIds = new Map<string, { epoch: string; position: number }>()
  let restoreIdsProgress: unknown
  const saved = new Map<string, ReplacementPlan>()
  const state = {
    forks: 0,
    replacements: 0,
    continues: 0,
    failBeforePromotion: false,
    refuseNativeAfterPlan: false
  }
  const promote = (plan: ReplacementPlan) => {
    const result = { ...plan.result, status: 'confirmed' } as const
    saved.set(plan.input.operationId, { ...plan, step: 'committed', result })
    history.push({
      type: 'change',
      cursor: { entry: history.length + 1, eventIndex: null },
      incarnation: candidate,
      definition: plan.definition,
      resume: plan.resume,
      change: plan.input.historyChange
    })
    return result
  }
  const open = (): RestoreHost &
    Pick<
      ReturnType<typeof import('../../host/host.js').createKeeperHost>,
      | 'readHistory'
      | 'readTurnIndexRow'
      | 'saveTurnIndex'
      | 'stageRestoreIds'
      | 'readRestoreIdsProgress'
      | 'hasRestorePrefixIds'
    > => ({
    historySnapshot: () => ({
      sessionId,
      segments: [
        {
          incarnation: undefined,
          base: 0,
          last: history.length,
          rewrite: null,
          bindings: [],
          seeds: new Map()
        }
      ],
      historyRevision: history.length,
      through: undefined,
      epoch: 'fixture',
      activeRewrite: null,
      compactions: savedCompactions(history),
      definition: history.at(-1)?.definition ?? definition,
      resume: history.at(-1)?.resume,
      tail: {
        incarnation: history.at(-1)?.incarnation ?? source,
        position: history.length,
        entry: history.length
      },
      version: String(history.length) as ReturnType<
        RestoreHost['historySnapshot']
      >['version']
    }),
    prepareHistory: async () => undefined,
    guardHistoryEpoch: () => ({
      assertOpen: () => undefined,
      check: () => true,
      release: () => undefined,
      close: () => undefined
    }),
    *historyPages(view, options) {
      const from = options?.after?.entry ?? 0
      for (let i = from; i < view.historyRevision; i++) {
        const row = history[i]!
        options?.onDecoded?.(1, serialize(row).byteLength)
        yield [row]
      }
    },
    readTurnIndexRow: (_id, row, maxBytes) => {
      const value = table.get(row)
      return maxBytes !== undefined && serialize(value).byteLength > maxBytes
        ? undefined
        : structuredClone(value)
    },
    saveTurnIndex: (_id, rows, fresh) => {
      if (fresh) table.clear()
      for (const row of rows) table.set(row.id, structuredClone(row.value))
    },
    readRestoreIdsProgress: () => structuredClone(restoreIdsProgress),
    stageRestoreIds: (_id, epoch, ids, progress) => {
      restoreIdsProgress = structuredClone(progress)
      for (const [key, position] of ids) {
        const previous = restoreIds.get(key)
        restoreIds.set(key, {
          epoch,
          position:
            previous?.epoch === epoch
              ? Math.min(position, previous.position)
              : position
        })
      }
    },
    hasRestorePrefixIds: async (_id, epoch, before, ids) =>
      ids.some(key => {
        const indexed = restoreIds.get(key)
        return indexed?.epoch === epoch && indexed.position <= before
      }),
    readHistory: () => ({
      entries: [...history],
      historyRevision: history.length,
      definition: history.at(-1)?.definition ?? definition,
      resume: history.at(-1)?.resume
    }),
    getConversationReplacement: ({ operationId }) => saved.get(operationId),
    replaceConversation: async request => {
      if (request.mode.kind === 'fork') {
        state.forks++
        if (!nativeFork)
          return { refused: { code: 'fork-unsupported', message: 'No fork.' } }
      }
      state.replacements++
      const plan: ReplacementPlan = {
        input: request,
        definition: {
          ...definition,
          ...request.target,
          incarnation: candidate
        },
        result: { from: source, to: candidate, status: 'pending' },
        step: 'planned'
      }
      saved.set(request.operationId, plan)
      if (state.failBeforePromotion) throw new Error('Host crashed.')
      if (state.refuseNativeAfterPlan && request.mode.kind === 'fork') {
        const refused = {
          code: 'fork-failed',
          message: 'Vendor rejected the fork.'
        }
        saved.set(request.operationId, {
          ...plan,
          step: 'abandoned',
          refusal: refused
        })
        return { refused }
      }
      return promote(plan)
    },
    continueConversationReplacement: async ({ operationId }) => {
      state.continues++
      const operation = saved.get(operationId)
      if (operation === undefined) throw new Error('Missing operation.')
      return promote(operation)
    }
  })
  const appendHistory = ({
    entries,
    incarnation
  }: {
    entries: readonly JsonValue[]
    incarnation?: Incarnation
  }) => {
    const current = history.at(-1)
    if (current === undefined) throw new Error('Missing history.')
    for (const change of entries) {
      history.push({
        ...current,
        ...(incarnation === undefined
          ? {}
          : {
              incarnation,
              definition: { ...current.definition, incarnation }
            }),
        type: 'change',
        change,
        cursor: { entry: history.length + 1, eventIndex: null }
      })
    }
    return { historyRevision: history.length }
  }
  return { open, saved, state, appendHistory }
}

test('restore keeps the session ID, publishes the cut atomically, and stages the handoff', async () => {
  const fake = fakeHost(false)
  const host = fake.open()
  const result = await restoreTo(host, input)
  const persisted = fake.saved.get(input.commandId)
  expect(persisted).toMatchObject({
    step: 'committed',
    input: {
      sessionId,
      mode: { kind: 'fresh' },
      firstPrompt: {
        text: expect.stringContaining('Keep me')
      }
    }
  })
  const restarted = fake.open()
  const history = restarted.readHistory({ sessionId })
  const view = projectHistory(sessionId, history)
  expect(
    view.entries.some(
      entry => entry.type === 'message.user' && entry.text === 'Drop me'
    )
  ).toBe(true)
  expect(view.entries).toContainEqual(
    expect.objectContaining({
      type: 'notice',
      message: expect.stringContaining('No fork.')
    })
  )
  expect(TurnIndex.activeItems(view.entries)).toHaveLength(1)
  expect(result).toMatchObject({
    pivotTurn: 'T2',
    nativePrefix: false,
    restoredMessageText: 'Drop me'
  })
  expect(await restoreTo(restarted, input)).toEqual(result)
  expect(fake.state).toMatchObject({ forks: 1, replacements: 1, continues: 0 })
  await expect(
    restoreTo(restarted, { ...input, at: { turnId: TurnId.nth(1) } })
  ).rejects.toThrow('already used for a different request')
})

test.each([
  true,
  false
])('restore saves supplied handoff exactly with native prefix: %s', async nativeFork => {
  const fake = fakeHost(nativeFork)
  const request = { ...input, handoff: '  App context\n\nExact.  ' }
  const result = await restoreTo(fake.open(), request)
  const saved = fake.saved.get(
    nativeFork ? `prefix/${input.commandId}` : input.commandId
  )
  expect(saved?.input.firstPrompt).toEqual({ text: request.handoff })
  expect(
    projectHistory(sessionId, fake.open().readHistory({ sessionId })).entries
  ).toContainEqual(
    expect.objectContaining({
      type: 'session.restored',
      handoff: request.handoff
    })
  )
  expect(await restoreTo(fake.open(), request)).toEqual(result)
  await expect(
    restoreTo(fake.open(), { ...request, handoff: 'different' })
  ).rejects.toMatchObject({
    kind: 'invalid-request',
    refusal: 'command-id-conflict'
  })
})

test.each([
  'unchanged',
  'bookkeeping',
  'conversation',
  'rewritten'
] as const)('restore rechecks only what was saved since it planned (%s)', async kind => {
  const fake = fakeHost(true)
  const host = fake.open()
  const historyPages = vi.spyOn(host, 'historyPages')
  const snapshot = host.historySnapshot
  let snapshots = 0
  host.historySnapshot = id => {
    if (++snapshots === 2 && kind === 'rewritten')
      return { ...snapshot(id), epoch: 'rewritten' }
    if (snapshots === 2 && kind !== 'unchanged')
      fake.appendHistory({
        entries: [
          kind === 'bookkeeping'
            ? { kind: 'quit-turn', turnId: 'old' }
            : {
                type: 'turn.started',
                id: 'late-turn',
                formatVersion: 1,
                sessionId: id,
                at: 10,
                turnId: 'late-turn'
              }
        ]
      })
    return snapshot(id)
  }
  const result = restoreTo(host, input)
  if (kind === 'conversation' || kind === 'rewritten') {
    await expect(result).rejects.toMatchObject({ refusal: 'stale-handoff' })
    expect(fake.state.replacements).toBe(0)
  } else {
    await expect(result).resolves.toMatchObject({ nativePrefix: true })
    expect(fake.state.replacements).toBe(1)
  }
  expect(historyPages.mock.calls.map(([, options]) => options?.after)).toEqual(
    kind === 'unchanged' || kind === 'rewritten'
      ? [undefined]
      : [undefined, { entry: 1, eventIndex: null }]
  )
})

test('restore lists array-index IDs first and other IDs in first-seen order', async () => {
  const fake = fakeHost(true)
  const host = fake.open()
  const ids = [
    '10',
    '02',
    '4294967295',
    '3',
    '4294967294',
    '000',
    '256',
    '3',
    '0',
    'b',
    '01',
    'a'
  ]
  fake.appendHistory({
    entries: [
      entry('pivot-message', {
        type: 'message.user',
        text: 'Cut here',
        steer: false
      }),
      entry('pivot-start', { type: 'turn.started', turnId: 'vendor-3' }),
      ...ids.map(id =>
        entry(id, {
          type: 'text.completed',
          turnId: 'vendor-3',
          text: id
        })
      ),
      entry('pivot-end', {
        type: 'turn.completed',
        turnId: 'vendor-3',
        outcome: 'completed'
      })
    ] as JsonValue[]
  })
  const result = await restoreTo(host, {
    ...input,
    at: { turnId: TurnId.nth(3) }
  })
  expect(result.discardedEventIds).toEqual([
    '0',
    '3',
    '10',
    '256',
    '4294967294',
    'pivot-message',
    '02',
    '4294967295',
    '000',
    'b',
    '01',
    'a',
    'pivot-start',
    'pivot-end'
  ])
})

test('cancelling restore during the history pass closes its pages without replacing', async () => {
  const fake = fakeHost(true)
  const host = fake.open()
  const cancel = new AbortController()
  const reason = new Error('Cancelled during the history pass')
  const pages = host.historyPages
  const replace = vi.spyOn(host, 'replaceConversation')
  let closed = false
  host.historyPages = function* (view, options) {
    try {
      for (const page of pages(view, options)) {
        yield page
        cancel.abort(reason)
        yield page
      }
    } finally {
      closed = true
    }
  }
  await expect(restoreTo(host, input, { signal: cancel.signal })).rejects.toBe(
    reason
  )
  expect(closed).toBe(true)
  expect(replace).not.toHaveBeenCalled()
  expect(fake.saved.size).toBe(0)
})

test('restore rejects a changed source incarnation even with the same display tail', async () => {
  const fake = fakeHost(true)
  const host = fake.open()
  const snapshot = host.historySnapshot
  const pages = vi.spyOn(host, 'historyPages')
  const replace = vi.spyOn(host, 'replaceConversation')
  let snapshots = 0
  host.historySnapshot = id => {
    if (++snapshots === 2)
      fake.appendHistory({
        incarnation: 'new-source' as Incarnation,
        entries: [{ kind: 'quit-turn', turnId: 'old' }]
      })
    return snapshot(id)
  }
  await expect(restoreTo(host, input)).rejects.toMatchObject({
    kind: 'invalid-request',
    message: 'The handoff is stale.'
  })
  expect(pages).toHaveBeenCalledTimes(1)
  expect(replace).not.toHaveBeenCalled()
  expect(fake.saved.size).toBe(0)
})

test.each([
  true,
  false
])('sliced restore matches the whole plan after earlier cuts, a replacement, and late batch delivery (%s)', async nativeFork => {
  const fake = fakeHost(nativeFork)
  const host = fake.open()
  const second = 'second-binding' as Incarnation
  const compacted = entry('old-compact', {
    type: 'session.compacted',
    compactionId: 'prior-summary',
    direction: 'up',
    pivotTurn: TurnId.nth(2),
    collapsedTurns: { from: TurnId.nth(1), to: TurnId.nth(1) },
    collapsedTurnIds: [TurnId.nth(1)],
    collapsedEventIds: [],
    summary: 'Kept summary',
    composedText: 'Context',
    handoff: '',
    userMessages: [],
    filesChanged: [],
    transcriptPath: null,
    fromBindingId: source,
    toBindingId: 'compacted-binding',
    nativePrefix: false
  })
  const restored = entry('old-restore', {
    type: 'session.restored',
    restorationId: 'prior-restore',
    pivotTurn: TurnId.nth(2),
    keptTurnIds: [TurnId.nth(1)],
    discardedTurns: { from: TurnId.nth(2), to: TurnId.nth(2) },
    discardedTurnIds: [TurnId.nth(2)],
    discardedEventIds: [],
    restoredMessageText: 'Drop me',
    handoff: null,
    fromBindingId: 'compacted-binding',
    toBindingId: second,
    nativePrefix: false
  })
  const tail = reassignedLateSteer()
  tail.splice(
    2,
    0,
    entry('batch-message', {
      type: 'message.user',
      text: 'A batched message',
      messageId: 'batched',
      batchId: 'delivery',
      turnId: 'vendor-1',
      steer: false
    })
  )
  fake.appendHistory({
    incarnation: second,
    entries: [compacted, restored, ...tail] as JsonValue[]
  })
  const request = { ...input, at: { turnId: TurnId.nth(5) } }
  const before = projectHistory(sessionId, host.readHistory({ sessionId }))
  const whole = planRestore(request, before.entries, before.initialBindingId)
  await extendTurnIndex(host, sessionId, {
    repairRestoreIndex: true,
    every: 3,
    name: (_provider, model) => unreadModelName(model)
  })
  const phases: string[] = []
  const result = await restoreTo(host, request, {
    diagnostic: phase => {
      phases.push(phase)
      return () => {}
    }
  })
  expect(result).toEqual({
    restorationId: result.restorationId,
    bindingId: result.bindingId,
    nativePrefix: nativeFork,
    pivotTurn: whole.pivotTurn,
    keptTurnIds: whole.keptTurnIds,
    discardedTurns: whole.discardedTurns,
    discardedTurnIds: whole.discardedTurnIds,
    discardedEventIds: whole.discardedEventIds,
    restoredMessageText: whole.restoredMessageText
  })
  const saved = fake.saved.get(
    nativeFork ? `prefix/${input.commandId}` : input.commandId
  )
  const marker =
    saved === undefined
      ? undefined
      : historyChange(saved.input.historyChange)?.event
  const { bindingId, ...restoredResult } = result
  expect(marker).toEqual({
    ...restoredResult,
    type: 'session.restored',
    id: marker?.id,
    at: marker?.at,
    formatVersion: 1,
    sessionId,
    handoff: nativeFork ? null : whole.handoff,
    fromBindingId: second,
    toBindingId: bindingId
  })
  expect(phases.filter(phase => phase === 'generate-handoff')).toHaveLength(
    nativeFork ? 0 : 1
  )
  const final = projectHistory(sessionId, host.readHistory({ sessionId }))
  const suffix = [marker]
  if (!nativeFork && marker !== undefined)
    suffix.push({
      type: 'notice',
      id: `event-${createHash('sha256').update(candidate).update('\0').update(`notice/${marker.id}`).digest('hex')}`,
      formatVersion: 1,
      sessionId,
      at: marker.at,
      message:
        'The provider could not fork the conversation. Continuing with a text handoff. No fork.'
    })
  expect(final.entries).toEqual([...before.entries, ...suffix])
  expect(await restoreTo(host, request)).toEqual(result)
  expect(
    projectHistory(sessionId, host.readHistory({ sessionId })).entries
  ).toEqual(final.entries)
  expect(phases).toContain('read-restore-window')
  expect(phases).not.toContain('read-project-history')
})

test.each([
  false,
  true
])('restore at a newly appended turn reads a bounded tail (ordinary head refreshed: %s)', async refreshed => {
  const previous = 1_024
  const log = turns(
    Array.from({ length: previous + 2 }, (_, index) => `message ${index + 1}`)
  )
  const fake = fakeHost(
    true,
    Array.from({ length: previous }, (_, index) =>
      log.slice(index * 4, index * 4 + 4)
    )
  )
  const host = fake.open()
  const name = (_provider: string, model: string) => unreadModelName(model)
  await extendTurnIndex(host, sessionId, {
    every: 16,
    name,
    repairRestoreIndex: true
  })
  fake.appendHistory({ entries: log.slice(previous * 4) as JsonValue[] })
  if (refreshed) await extendTurnIndex(host, sessionId, { every: 16, name })

  const request = { ...input, at: { messageId: `message-${previous + 1}` } }
  const before = projectHistory(sessionId, host.readHistory({ sessionId }))
  const whole = planRestore(request, before.entries, before.initialBindingId)
  const publish = vi.spyOn(host, 'saveTurnIndex')
  const repair = vi.fn()
  const phases = new Map<string, string | undefined>()
  const pages = host.historyPages
  const offsets: number[] = []
  let decoded = 0
  let decodedBytes = 0
  host.historyPages = function* (view, options) {
    offsets.push(options?.after?.entry ?? 0)
    for (const page of pages(view, options)) {
      decoded += page.length
      for (const row of page) decodedBytes += serialize(row).byteLength
      yield page
    }
  }
  const result = await restoreTo(host, request, {
    requestTurnIndex: repair,
    diagnostic: phase => (_status, _error, detail) => {
      phases.set(phase, detail)
    }
  })
  expect(result).toMatchObject({
    nativePrefix: true,
    pivotTurn: whole.pivotTurn,
    keptTurnIds: whole.keptTurnIds,
    discardedTurnIds: whole.discardedTurnIds,
    discardedEventIds: whole.discardedEventIds,
    restoredMessageText: whole.restoredMessageText
  })
  expect(fake.saved.get(`prefix/${request.commandId}`)?.input.mode).toEqual({
    kind: 'fork',
    point: { kind: 'through-turn', turnId: `vendor-${previous}` }
  })
  expect(phases.get('read-restore-window')).toEqual(
    `indexPath=${refreshed ? 'exact' : 'overlay'} publishedCursor=${previous + (refreshed ? 8 : 0)} restoreProofCursor=${previous} rowsDecoded=${decoded} bytesDecoded=${decodedBytes} indexMiss=none`
  )
  expect(phases.has('read-project-history')).toBe(false)
  expect(offsets.every(offset => offset >= previous - 16)).toBe(true)
  expect(decoded).toBeGreaterThan(0)
  expect(decodedBytes).toBeGreaterThan(decoded)
  expect(decoded).toBeLessThanOrEqual(32)
  expect(publish).not.toHaveBeenCalled()
  expect(repair).toHaveBeenCalledTimes(refreshed ? 0 : 1)
})

test('an over-budget restore overlay falls back before decoding a suffix row', async () => {
  const fake = fakeHost(true)
  const host = fake.open()
  await extendTurnIndex(host, sessionId, {
    name: (_provider, model) => unreadModelName(model),
    repairRestoreIndex: true
  })
  fake.appendHistory({
    entries: turns(['one', 'two', 'three']).slice(8) as JsonValue[]
  })
  const fitsActiveDisplayRange = vi.fn(() => false)
  const phases = new Map<string, string | undefined>()
  await restoreTo(
    { ...host, fitsActiveDisplayRange },
    { ...input, at: { turnId: TurnId.nth(3) } },
    {
      diagnostic: phase => (_status, _error, detail) => {
        phases.set(phase, detail)
      }
    }
  )
  expect(fitsActiveDisplayRange).toHaveBeenCalledWith(
    expect.objectContaining({ historyRevision: 5 }),
    1,
    8 * 1024 * 1024
  )
  expect(phases.get('read-restore-window')).toBe(
    'indexPath=none publishedCursor=1 restoreProofCursor=1 rowsDecoded=0 bytesDecoded=0 indexMiss=overlay-active-display-budget'
  )
  expect(phases.has('read-project-history')).toBe(true)
})

test.each([
  32, 8000
])('restore bounds checkpoint decoding after %s finished compactions and one tiny append', async count => {
  const log = [
    ...Array.from({ length: count }, (_, index) =>
      entry(`finish-${index}`, {
        type: 'compaction.finished',
        turnId: null,
        attemptId: `attempt-${index}-${'x'.repeat(180)}`,
        outcome: 'completed',
        message: null
      })
    ),
    ...turns(['one', 'two', 'three'])
  ]
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  const directory = await mkdtemp(join(tmpdir(), 'hyper-restore-checkpoint-'))
  const store = DurableSessionStore.create<JsonValue>(directory, definition)
  const reads: { row: number; bytes: number; limit: number | undefined }[] = []
  const phases = new Map<string, string | undefined>()
  try {
    host.saveTurnIndex = (_session, rows, fresh) =>
      store.saveTurnIndex(rows, fresh)
    host.readTurnIndexRow = (_session, row, limit) => {
      const value = store.turnIndexRow(row, limit)
      reads.push({ row, bytes: serialize(value).byteLength, limit })
      return value
    }
    await extendTurnIndex(host, sessionId, {
      every: count + 4,
      name: (_provider, model) => unreadModelName(model),
      repairRestoreIndex: true
    })
    const fullTail = store.turnIndexRow(-1)
    expect(serialize(fullTail).byteLength).toBeGreaterThan(count * 64)
    if (count > 100) expect(store.turnIndexRow(-1, 512 * 1024)).toBeUndefined()
    reads.length = 0
    fake.appendHistory({
      entries: [
        entry('late-notice', { type: 'notice', message: 'Ready.' })
      ] as JsonValue[]
    })
    await restoreTo(
      host,
      { ...input, at: { turnId: TurnId.nth(3) } },
      {
        diagnostic: phase => (_status, _error, detail) => {
          phases.set(phase, detail)
        }
      }
    )
    expect(
      reads.every(
        ({ row, bytes, limit }) =>
          row !== -1 && limit !== undefined && bytes <= limit
      )
    ).toBe(true)
    const tail = reads.find(({ row }) => row === Number.MIN_SAFE_INTEGER)
    expect(tail?.limit).toBe(512 * 1024)
    if (count > 100) {
      expect(tail?.bytes).toBeLessThan(256)
      expect(phases.get('read-restore-window')).toContain(
        'rowsDecoded=0 bytesDecoded=0 indexMiss=overlay-tail-checkpoint-missing-or-oversized'
      )
      expect(phases.has('read-project-history')).toBe(true)
    } else {
      expect(tail?.bytes).toBeLessThan(64 * 1024)
      expect(phases.get('read-restore-window')).toContain('indexPath=overlay')
      expect(phases.has('read-project-history')).toBe(false)
    }
  } finally {
    store.close()
    await rm(directory, { recursive: true })
  }
})

test.each([
  'current',
  'legacy publication',
  'no publication',
  'long incarnation chain',
  'stale',
  'stale legacy publication'
] as const)('a head over 2 MiB is decoded only for an exact restore (%s)', async publication => {
  const stale =
    publication === 'stale' || publication === 'stale legacy publication'
  const log = turns(
    Array.from({ length: 32 }, (_, index) => `message ${index}`)
  )
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  if (publication === 'long incarnation chain') {
    const snapshot = host.historySnapshot
    const archives = Array.from({ length: 2048 }, (_, base) => ({
      incarnation:
        `retired-incarnation-${base.toString().padStart(12, '0')}` as Incarnation,
      base,
      last: base + 1,
      rewrite: null,
      bindings: [],
      seeds: new Map()
    }))
    host.historySnapshot = id => {
      const view = snapshot(id)
      return { ...view, segments: [...archives, ...view.segments] }
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'hyper-restore-large-head-'))
  const store = DurableSessionStore.create<JsonValue>(directory, definition)
  const headReads: (number | undefined)[] = []
  const phases = new Map<string, string | undefined>()
  try {
    // A large settings field can make the head exceed the overlay budget
    // independently of the size of the replay window.
    host.saveTurnIndex = (_session, rows, fresh) =>
      store.saveTurnIndex(
        rows.flatMap(row => {
          if (
            ((publication === 'legacy publication' ||
              publication === 'stale legacy publication' ||
              publication === 'no publication') &&
              row.id === Number.MIN_SAFE_INTEGER + 1) ||
            (publication === 'no publication' && row.id === -2)
          )
            return []
          return [
            {
              ...row,
              value:
                row.id === 0
                  ? {
                      ...(row.value as object),
                      settings: { systemPrompt: 'x'.repeat(2 * 1024 * 1024) }
                    }
                  : row.value
            }
          ]
        }),
        fresh
      )
    host.readTurnIndexRow = (_session, row, limit) => {
      if (row === 0) headReads.push(limit)
      return store.turnIndexRow(row, limit)
    }
    await extendTurnIndex(host, sessionId, {
      every: 8,
      name: (_provider, model) => unreadModelName(model),
      repairRestoreIndex: true
    })
    expect(store.turnIndexRow(0, 2 * 1024 * 1024)).toBeUndefined()
    expect(store.turnIndexRow(0)).toBeDefined()
    if (publication === 'long incarnation chain') {
      expect(store.turnIndexRow(-2, 64 * 1024)).toBeUndefined()
      expect(store.turnIndexRow(-2)).toBeDefined()
      const stamp = store.turnIndexRow(Number.MIN_SAFE_INTEGER + 1, 256)
      expect(stamp).toMatchObject({ historyVersion: String(log.length) })
    }
    if (publication === 'stale legacy publication') {
      expect(store.turnIndexRow(Number.MIN_SAFE_INTEGER + 1)).toBeUndefined()
      expect(store.turnIndexRow(-2, 64 * 1024)).toBeDefined()
    }
    headReads.length = 0
    if (stale)
      fake.appendHistory({
        entries: [
          entry('late-notice', { type: 'notice', message: 'Ready.' })
        ] as JsonValue[]
      })
    const pages = vi.spyOn(host, 'historyPages')
    const requestTurnIndex = vi.fn()
    const result = await restoreTo(
      host,
      { ...input, at: { turnId: TurnId.nth(32) } },
      {
        requestTurnIndex,
        diagnostic: phase => (_status, _error, detail) => {
          phases.set(phase, detail)
        }
      }
    )
    expect(result.pivotTurn).toBe(TurnId.nth(32))
    if (publication === 'no publication')
      expect(requestTurnIndex).toHaveBeenCalledWith(sessionId)
    if (stale) {
      expect(headReads).toEqual([2 * 1024 * 1024])
      expect(phases.has('read-project-history')).toBe(true)
    } else {
      expect(headReads).toEqual([2 * 1024 * 1024, undefined])
      expect(phases.get('read-restore-window')).toContain('indexPath=exact')
      expect(phases.has('read-project-history')).toBe(false)
      expect(pages).toHaveBeenCalledOnce()
      expect(pages.mock.calls[0]?.[1]?.after?.entry).toBeGreaterThan(100)
    }
  } finally {
    store.close()
    await rm(directory, { recursive: true })
  }
})

test('a stale restore window with no checkpoint never reads from row zero', async () => {
  const fake = fakeHost(true)
  const host = fake.open()
  await extendTurnIndex(host, sessionId, {
    name: (_provider, model) => unreadModelName(model),
    repairRestoreIndex: true
  })
  fake.appendHistory({
    entries: turns(['one', 'two', 'three']).slice(8) as JsonValue[]
  })
  const pages = vi.spyOn(host, 'historyPages')
  const phases = new Map<string, string | undefined>()
  await restoreTo(
    host,
    { ...input, at: { turnId: TurnId.nth(3) } },
    {
      diagnostic: phase => (_status, _error, detail) => {
        phases.set(phase, detail)
      }
    }
  )
  expect(phases.get('read-restore-window')).toContain(
    'indexMiss=overlay-window-checkpoint-missing'
  )
  expect(phases.has('read-project-history')).toBe(true)
  expect(pages.mock.calls.map(([, options]) => options?.after?.entry)).toEqual([
    1,
    undefined
  ])
})

test('a cold restore names the index miss and counts no indexed rows', async () => {
  const phases = new Map<string, string | undefined>()
  await restoreTo(fakeHost(true).open(), input, {
    diagnostic: phase => (_status, _error, detail) => {
      phases.set(phase, detail)
    }
  })
  expect(phases.get('read-restore-window')).toBe(
    'indexPath=none publishedCursor=null restoreProofCursor=null rowsDecoded=0 bytesDecoded=0 indexMiss=head-missing-unreadable-or-oversized'
  )
  expect(phases.has('read-project-history')).toBe(true)
})

test('repeating a restore after a crash continues the recorded fork without replanning', async () => {
  const fake = fakeHost(true)
  fake.state.failBeforePromotion = true
  await expect(restoreTo(fake.open(), input)).rejects.toThrow('Host crashed.')
  const restarted = fake.open()
  expect(
    TurnIndex.activeItems(
      projectHistory(sessionId, restarted.readHistory({ sessionId })).entries
    )
  ).toHaveLength(2)
  const result = await restoreTo(restarted, input)
  expect(result.nativePrefix).toBe(true)
  expect(fake.saved.get(`prefix/${input.commandId}`)?.input).toMatchObject({
    mode: { kind: 'fork', point: { kind: 'through-turn', turnId: 'vendor-1' } }
  })
  expect(
    fake.saved.get(`prefix/${input.commandId}`)?.input.firstPrompt
  ).toBeUndefined()
  expect(fake.state).toMatchObject({ forks: 1, replacements: 1, continues: 1 })
})

test('summarize publishes the transcript and marker together, and reuses its saved result', async () => {
  const fake = fakeHost(false)
  const host = {
    ...fake.open(),
    hasPendingPrompt: () => false,
    hasPendingSteer: () => false,
    hasPendingDeferredCommands: () => false,
    forksAsItIs: async () => true,
    sessionSnapshot: () => ({
      definition,
      resume: undefined,
      resumeStatus: undefined,
      expected: { incarnation: source, historyRevision: 1 },
      historyTail: { incarnation: source, position: 1, entry: 1 },
      idle: true,
      agentGone: false,
      activeTurnId: null,
      openRequests: 0,
      start: undefined,
      forkedFrom: undefined,
      since: undefined,
      pastVendorSessionIds: [],
      hasUserMessages: false,
      summary: {}
    }),
    send: vi.fn(),
    interactiveRequest: () => undefined,
    createSession: vi.fn(),
    ensureAgent: vi.fn(),
    deleteSession: vi.fn(),
    deleteScratch: vi.fn(),
    cleanupWork: <T>(action: () => Promise<T>) => action()
  }
  const directory = await mkdtemp(join(tmpdir(), 'hyper-summary-host-'))
  try {
    const options = {
      sessionDirectory: () => directory,
      scratchTarget: vi.fn()
    }
    const compaction = {
      ...input,
      commandId: 'summary-once',
      direction: 'up' as const,
      writeTranscriptFile: true,
      summarizer: vi.fn(async () => 'A summary')
    }
    const result = await summarize(host, compaction, options)
    expect(result).toMatchObject({
      direction: 'above',
      collapsedTurnIds: ['T1'],
      summary: 'A summary'
    })
    expect(result.transcriptPath).toBeTruthy()
    expect(await readFile(result.transcriptPath ?? '', 'utf8')).toContain(
      'Keep me'
    )
    expect(fake.saved.get(compaction.commandId)).toMatchObject({
      step: 'committed',
      input: { firstPrompt: { text: expect.stringContaining('A summary') } }
    })
    expect(await summarize(host, compaction, options)).toEqual(result)
    expect(compaction.summarizer).toHaveBeenCalledOnce()
    expect(options.scratchTarget).not.toHaveBeenCalled()
    expect(host.ensureAgent).not.toHaveBeenCalled()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const switchSetup = (
  summary: HistorySummary = {},
  pending?: 'prompt' | 'steer' | 'deferred'
) => {
  const fake = fakeHost(false)
  const base = fake.open()
  const host = {
    ...base,
    appendHistory: fake.appendHistory,
    hasPendingPrompt: () => pending === 'prompt',
    hasPendingSteer: () => pending === 'steer',
    hasPendingDeferredCommands: () => pending === 'deferred',
    forksAsItIs: async () => true,
    sessionSnapshot: () => ({
      definition,
      resume: undefined,
      resumeStatus: undefined,
      expected: { incarnation: source, historyRevision: 1 },
      historyTail: { incarnation: source, position: 1, entry: 1 },
      idle: true,
      agentGone: false,
      activeTurnId: null,
      openRequests: 0,
      start: undefined,
      forkedFrom: undefined,
      since: undefined,
      pastVendorSessionIds: [],
      hasUserMessages: false,
      summary
    }),
    replaceConversation: async (
      request: Parameters<RestoreHost['replaceConversation']>[0]
    ) => {
      const result = await base.replaceConversation(request)
      if ('refused' in result) return result
      return { ...result, firstPrompt: 'pending' as const }
    }
  }
  const provider = 'second' as ProviderId
  const model = 'second-model'
  const options = {
    catalogue: async () =>
      catalogueSchema.parse({
        provider,
        plan: null,
        fetchedAt: 0,
        models: [
          {
            id: model,
            maker: 'Second',
            family: null,
            version: null,
            displayName: 'Second',
            contextWindow: null,
            options: []
          }
        ]
      }),
    nameModel: (_provider: string, model: string) => unreadModelName(model),
    canDeliverHandoff: () => true,
    target: async () => ({
      providerId: provider,
      settings: { model },
      declaredTools: definition.declaredTools
    })
  }
  return { fake, host, options, provider, model }
}

test('switch publishes the binding and handoff and retains the first public result', async () => {
  const { fake, host, options, provider, model } = switchSetup()
  const built = await handoff(host, { sessionId, provider, model }, options)
  expect(built.text).toContain('Keep me')
  const request = {
    sessionId,
    provider,
    model,
    commandId: 'switch-once',
    handoff: built.text,
    throughEventId: built.throughEventId,
    built: {
      mode: built.mode,
      turns: built.turns,
      included: built.included,
      omitted: built.omitted
    }
  }
  const result = await switchSession(host, request, options)
  expect(result).toMatchObject({
    mode: 'full',
    resumed: false,
    delivery: { state: 'pending' }
  })
  expect(fake.saved.get(request.commandId)).toMatchObject({
    step: 'committed',
    input: { firstPrompt: { text: built.text } }
  })
  expect(
    projectHistory(sessionId, host.readHistory({ sessionId })).entries
  ).toContainEqual(
    expect.objectContaining({
      type: 'session.switched',
      sessionId,
      to: expect.objectContaining({ provider })
    })
  )
  expect(await switchSession(host, request, options)).toEqual(result)
  expect(fake.state.replacements).toBe(1)
  await expect(
    switchSession(host, { ...request, handoff: 'different' }, options)
  ).rejects.toThrow('already used for a different request')
})

const waiting = (state: 'none' | 'handed-over' | 'missed') => ({
  observedQueue: {
    queue: {
      ...emptyMessageQueue,
      stopped: true,
      queued: [
        {
          messageId: 'waiting',
          text: 'waiting',
          handover:
            state === 'missed'
              ? { state, turnId: null }
              : state === 'handed-over'
                ? { state }
                : { state }
        }
      ]
    },
    echoes: new Set<string>()
  }
})

test.each([
  ['a queued message handed to the agent', waiting('handed-over'), undefined],
  ['a prompt not yet started', {}, 'prompt'],
  ['a steer not yet settled', {}, 'steer'],
  ['a send saved for the next host', {}, 'deferred']
] as const)('switch refuses %s', async (_label, summary, pending) => {
  const { host, options, provider, model } = switchSetup(summary, pending)
  const built = await handoff(host, { sessionId, provider, model }, options)
  await expect(
    switchSession(
      host,
      {
        sessionId,
        provider,
        model,
        handoff: built.text,
        throughEventId: built.throughEventId
      },
      options
    )
  ).rejects.toThrow('A message already handed to the agent prevents switching.')
})

test.each([
  'none',
  'missed'
] as const)('switch takes a session whose queue is only waiting (%s)', async state => {
  const { host, options, provider, model } = switchSetup(waiting(state))
  const built = await handoff(host, { sessionId, provider, model }, options)
  await expect(
    switchSession(
      host,
      {
        sessionId,
        provider,
        model,
        handoff: built.text,
        throughEventId: built.throughEventId
      },
      options
    )
  ).resolves.toMatchObject({ delivery: { state: 'pending' } })
})

test.each([
  true,
  false
])('indexed restore matches the whole plan with native fork %s', async native => {
  const count = 80
  const log = turns(Array.from({ length: count }, (_, i) => `message ${i}`))
  const pivot = count - 2
  const late = entry('late', {
    type: 'message.user',
    messageId: 'late-steer',
    text: 'late steer',
    steer: true,
    turnId: `vendor-${pivot - 1}`
  })
  log.splice((pivot - 1) * 4 + 2, 0, late)
  const collapsed = [TurnId.nth(2), TurnId.nth(3)]
  const compacted = entry('early-summary', {
    type: 'session.compacted',
    compactionId: 'summary',
    direction: 'up',
    pivotTurn: TurnId.nth(4),
    collapsedTurns: { from: collapsed[0], to: collapsed[1] },
    collapsedTurnIds: collapsed,
    collapsedEventIds: ['e10', 'e20'],
    summary: 'Kept summary',
    composedText: 'Keep this text',
    handoff: '',
    userMessages: [],
    filesChanged: [],
    transcriptPath: null,
    fromBindingId: source,
    toBindingId: source,
    nativePrefix: true
  })
  log.splice(
    16,
    0,
    compacted,
    entry('retained-notice-a', { type: 'notice', message: 'retained notice' }),
    entry('retained-notice-b', {
      type: 'notice',
      message: 'another retained notice'
    })
  )
  const request = { ...input, at: { messageId: `message-${pivot}` } }
  const runs = []
  for (const warm of [false, true]) {
    const fake = fakeHost(
      native,
      log.map(event => [event])
    )
    const host = fake.open()
    let rows = 0
    const pages = host.historyPages
    host.historyPages = function* (...args) {
      for (const page of pages(...args)) {
        rows += page.length
        yield page
      }
    }
    if (warm)
      await extendTurnIndex(host, sessionId, {
        repairRestoreIndex: true,
        name: (_provider, model) => unreadModelName(model),
        every: 32
      })
    rows = 0
    const queued = vi.fn()
    const result = await restoreTo(host, request, { requestTurnIndex: queued })
    if (warm) expect(queued).not.toHaveBeenCalled()
    else expect(queued).toHaveBeenCalledOnce()
    const operation = fake.saved.get(
      native ? `prefix/${input.commandId}` : input.commandId
    )!
    const { restorationId, bindingId, ...cut } = result
    runs.push({
      cut,
      handoff: operation.input.firstPrompt?.text,
      mode: operation.input.mode,
      rows
    })
  }
  const { rows: coldRows, ...cold } = runs[0]!
  const { rows: warmRows, ...warm } = runs[1]!
  expect(warm).toEqual(cold)
  if (native) expect(warmRows).toBeLessThan(coldRows / 4)
})

test('restore restarts a pinned window if a saved row is rewritten', async () => {
  const log = turns(Array.from({ length: 40 }, (_, i) => `message ${i}`))
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  let epoch = 'first'
  const snapshot = host.historySnapshot
  host.historySnapshot = id => ({ ...snapshot(id), epoch })
  host.guardHistoryEpoch = (_id, pinned) => ({
    check: () => epoch === pinned,
    assertOpen: () => undefined,
    release: () => undefined,
    close: () => undefined
  })
  await extendTurnIndex(host, sessionId, {
    repairRestoreIndex: true,
    every: 16,
    name: (_provider, model) => unreadModelName(model)
  })
  let rewrites = 0
  const pages = host.historyPages
  host.historyPages = function* (...args) {
    for (const page of pages(...args)) {
      if (args[1]?.after !== undefined && rewrites === 0) {
        epoch = 'rewritten'
        rewrites++
      }
      yield page
    }
  }
  const queued = vi.fn()
  const request = { ...input, at: { turnId: TurnId.nth(39) } }
  const result = await restoreTo(host, request, { requestTurnIndex: queued })
  expect(rewrites).toBe(1)
  expect(queued).toHaveBeenCalledOnce()
  expect(fake.state.replacements).toBe(1)
  expect(result).toMatchObject({
    pivotTurn: TurnId.nth(39),
    discardedTurnIds: [TurnId.nth(39), TurnId.nth(40)],
    restoredMessageText: 'message 38'
  })
})

test('restore uses the whole cut and queues a rebuild if a published checkpoint is missing', async () => {
  const log = turns(Array.from({ length: 40 }, (_, i) => `message ${i}`))
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  await extendTurnIndex(host, sessionId, {
    repairRestoreIndex: true,
    every: 16,
    name: (_provider, model) => unreadModelName(model)
  })
  const read = host.readTurnIndexRow
  host.readTurnIndexRow = (id, row) => (row === 0 ? read(id, row) : undefined)
  const queued = vi.fn()
  const request = { ...input, at: { turnId: TurnId.nth(39) } }
  const result = await restoreTo(host, request, { requestTurnIndex: queued })
  expect(queued.mock.calls).toEqual([[sessionId, true]])
  expect(result).toMatchObject({
    pivotTurn: TurnId.nth(39),
    discardedTurnIds: [TurnId.nth(39), TurnId.nth(40)],
    restoredMessageText: 'message 38'
  })
})

test('a repeated message key selects its first visible turn', async () => {
  const log = turns(Array.from({ length: 40 }, (_, i) => `message ${i}`))
  const repeated = log[37 * 4]
  if (repeated?.type !== 'message.user')
    throw new Error('Missing fixture message.')
  log[37 * 4] = { ...repeated, messageId: 'message-2' }
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  await extendTurnIndex(host, sessionId, {
    repairRestoreIndex: true,
    every: 16,
    name: (_provider, model) => unreadModelName(model)
  })
  const result = await restoreTo(host, {
    ...input,
    at: { messageId: 'message-2' }
  })
  expect(result.pivotTurn).toBe(TurnId.nth(2))
  expect(result.restoredMessageText).toBe('message 1')
})

const compareRestore = async ({
  log,
  pivot,
  spacing,
  restoreIndex
}: {
  log: readonly LogEntry[]
  pivot: number
  spacing?: number
  restoreIndex?: DurableSessionStore<JsonValue>
}) => {
  const request = { ...input, at: { turnId: TurnId.nth(pivot) } }
  const runs = []
  for (const warm of [false, true]) {
    const fake = fakeHost(
      true,
      log.map(event => [event])
    )
    const host = fake.open()
    if (restoreIndex !== undefined) {
      host.stageRestoreIds = (_id, epoch, ids, progress) =>
        restoreIndex.stageRestoreIds(epoch, ids, progress)
      host.readRestoreIdsProgress = () => restoreIndex.restoreIdsProgress()
      host.hasRestorePrefixIds = async (_id, epoch, before, ids) =>
        restoreIndex.hasRestorePrefixIds(epoch, before, ids)
    }
    if (warm)
      await extendTurnIndex(host, sessionId, {
        repairRestoreIndex: true,
        name: (_provider, model) => unreadModelName(model),
        ...(spacing === undefined ? {} : { every: spacing })
      })
    let rows = 0
    let scans = 0
    const pages = host.historyPages
    host.historyPages = function* (...args) {
      scans++
      for (const page of pages(...args)) {
        rows += page.length
        yield page
      }
    }
    const start = performance.now()
    const { restorationId, bindingId, ...cut } = await restoreTo(host, request)
    const elapsed = performance.now() - start
    const saved =
      fake.saved.get(input.commandId) ??
      fake.saved.get(`prefix/${input.commandId}`)
    const handoff = saved?.input.firstPrompt?.text
    runs.push({ cut, handoff, mode: saved?.input.mode, rows, elapsed, scans })
  }
  const {
    rows: beforeRows,
    elapsed: beforeMs,
    scans: beforeScans,
    ...cold
  } = runs[0]!
  const {
    rows: afterRows,
    elapsed: afterMs,
    scans: afterScans,
    ...warm
  } = runs[1]!
  expect(warm).toEqual(cold)
  return {
    cut: warm.cut,
    beforeRows,
    beforeMs,
    beforeScans,
    afterRows,
    afterMs,
    afterScans
  }
}

test('a repeated turn-start ID across a checkpoint keeps the whole resolver’s first visible occurrence', async () => {
  const log = turns(Array.from({ length: 40 }, (_, i) => `message ${i}`))
  const laterStart = 37 * 4 + 1
  log[laterStart] = { ...log[laterStart]!, id: log[1]!.id }
  const { cut } = await compareRestore({ log, pivot: 38, spacing: 16 })
  expect(cut.pivotTurn).toBe(TurnId.nth(38))
  expect(cut.keptTurnIds).toEqual([])
})

test('late retained items and earlier requests do not reopen the retained prefix or refold the suffix', async () => {
  const samples = []
  for (const padding of [0, 512]) {
    const log = turns(Array.from({ length: 80 }, (_, i) => `message ${i}`))
    log.splice(
      2,
      0,
      entry('early-approval', {
        type: 'approval.requested',
        turnId: 'vendor-1',
        approvalId: 'early',
        subject: { kind: 'other', title: 'An early request' },
        choices: []
      }),
      ...Array.from({ length: padding }, (_, i) =>
        entry(`retained-${i}`, {
          type: 'text.completed',
          turnId: 'vendor-1',
          text: 'retained payload'
        })
      )
    )
    log.splice(
      -1,
      0,
      entry('late-retained-answer', {
        type: 'text.completed',
        turnId: 'vendor-1',
        text: 'late answer'
      }),
      entry('late-decision', {
        type: 'approval.resolved',
        turnId: 'vendor-80',
        approvalId: 'early',
        outcome: 'approved',
        choiceId: 'yes'
      })
    )
    const sample = await compareRestore({ log, pivot: 78, spacing: 32 })
    expect(sample.cut.nativePrefix).toBe(true)
    expect(sample.afterScans).toBe(1)
    expect(sample.afterRows).toBeLessThan(64)
    samples.push(sample.afterRows)
  }
  expect(samples[1]).toBe(samples[0])
})

test.skipIf(process.env['HYPER_RESTORE_MEASURE'] !== '1')(
  'measure shallow, middle, and deep native restores on the same generated history',
  async () => {
    const count = 21_000
    const log = turns(Array.from({ length: count }, (_, i) => `message ${i}`))
    for (const [depth, pivot] of [
      ['shallow', count - 2],
      ['middle', 13_000],
      ['deep', 6_500]
    ] as const) {
      const { cut, ...timing } = await compareRestore({ log, pivot })
      expect(cut.nativePrefix).toBe(true)
      expect(timing.afterScans).toBe(1)
      expect(timing.afterRows).toBeLessThan(timing.beforeRows)
      console.log(
        JSON.stringify({
          depth,
          pivot,
          discardedTurns: cut.discardedTurnIds.length,
          discardedEventIds: cut.discardedEventIds.length,
          ...timing
        })
      )
    }
  }
)

test('a helper answer sharing a retained answer ID cannot discard the retained answer', async () => {
  const log = turns(Array.from({ length: 160 }, (_, i) => `message ${i}`))
  const shared = log[2]!.id
  log.splice(
    -1,
    0,
    entry(shared, {
      type: 'text.completed',
      turnId: 'vendor-160',
      helperId: 'helper',
      text: 'a helper answer inside the discarded turn'
    })
  )
  const directory = await mkdtemp(join(tmpdir(), 'hyper-restore-prefix-'))
  const restoreIndex = DurableSessionStore.create<JsonValue>(
    directory,
    definition
  )
  try {
    const { cut, beforeRows, afterRows } = await compareRestore({
      log,
      pivot: 160,
      spacing: 32,
      restoreIndex
    })
    const projectedId = `event-${createHash('sha256').update(source).update('\0').update(shared).digest('hex')}`
    expect(cut.discardedEventIds).not.toContain(projectedId)
    // The indexed suffix is tried first, then the whole cut resolves the repeat.
    expect(afterRows).toBeGreaterThan(beforeRows)
  } finally {
    restoreIndex.close()
    await rm(directory, { recursive: true })
  }
})

test('a foreground range read after 10000 appends does not write either turn index', async () => {
  const log = turns(Array.from({ length: 80 }, (_, i) => `message ${i}`))
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  const name = (_provider: string, model: string) => unreadModelName(model)
  const head = await extendTurnIndex(host, sessionId, {
    repairRestoreIndex: true,
    every: 32,
    name
  })
  expect(head.restoreIdPositions).toBe('history-rows')
  fake.appendHistory({
    entries: Array.from({ length: 10_000 }, (_, i) =>
      entry(`appended-${i}`, { type: 'notice', message: 'appended' })
    ) as JsonValue[]
  })
  const writeIds = vi.spyOn(host, 'stageRestoreIds')
  const writeTurnIndex = vi.spyOn(host, 'saveTurnIndex')
  const requestTurnIndex = vi.fn()
  const parts = []
  for await (const part of readTurns(
    { ...host, requestTurnIndex },
    { sessionId, fromTurn: TurnId.nth(78), toTurn: TurnId.nth(78) },
    name
  ))
    parts.push(part)
  expect(parts.some(part => part.kind === 'turn')).toBe(true)
  expect(writeIds).not.toHaveBeenCalled()
  expect(writeTurnIndex).not.toHaveBeenCalled()
  expect(requestTurnIndex).toHaveBeenCalledExactlyOnceWith(sessionId)
})

test('a parked cold restore build resumes from its durably staged batch', async () => {
  const log = turns(Array.from({ length: 320 }, (_, i) => `message ${i}`))
  const fake = fakeHost(
    true,
    log.map(event => [event])
  )
  const host = fake.open()
  const directory = await mkdtemp(join(tmpdir(), 'hyper-restore-progress-'))
  let store = DurableSessionStore.create<JsonValue>(directory, definition)
  const parked = new Error('Parked the restore index')
  const name = (_provider: string, model: string) => unreadModelName(model)
  const options = { repairRestoreIndex: true, every: 64, name }
  let savedCursor = 0
  host.readRestoreIdsProgress = () => store.restoreIdsProgress()
  host.stageRestoreIds = (_id, epoch, ids, progress) => {
    store.stageRestoreIds(epoch, ids, progress)
    savedCursor = (progress as { cursor: number | null }).cursor ?? 0
  }
  try {
    await expect(
      extendTurnIndex(host, sessionId, {
        ...options,
        checkBackground: () => {
          if (savedCursor > 0) throw parked
        }
      })
    ).rejects.toBe(parked)
    expect(savedCursor).toBe(512)
    expect(store.restoreIdsProgress()).toMatchObject({
      cursor: savedCursor
    })
    store.close()
    store = DurableSessionStore.open<JsonValue>(directory)
    const pages = vi.spyOn(host, 'historyPages')
    const resumed = await extendTurnIndex(host, sessionId, options)
    expect(pages.mock.calls.map(([, range]) => range?.after?.entry)).toEqual([
      512
    ])
    expect(resumed.restoreIdPositions).toBe('history-rows')
    expect(resumed.position).toBe(log.length)
    expect(store.restoreIdsProgress()).toMatchObject({ cursor: log.length })
  } finally {
    store.close()
    await rm(directory, { recursive: true })
  }
})

test('restore staging checkpoints stay small through open tool output and completed compactions', async () => {
  const log = [
    ...turns(['one']),
    entry('open-tool', {
      type: 'tool.started',
      turnId: 'vendor-1',
      toolCallId: 'open',
      kind: 'command',
      name: 'command',
      input: 'read fixture'
    }),
    entry('large-output', {
      type: 'tool.output',
      turnId: 'vendor-1',
      toolCallId: 'open',
      text: 'x'.repeat(512 * 1024)
    }),
    ...Array.from({ length: 1500 }, (_, index) => {
      const attemptId = `attempt-${index}`
      return [
        entry(`compaction-start-${index}`, {
          type: 'compaction.started',
          turnId: null,
          attemptId
        }),
        entry(`compaction-finish-${index}`, {
          type: 'compaction.finished',
          turnId: null,
          attemptId,
          outcome: 'completed',
          message: null
        })
      ]
    }).flat()
  ]
  const host = fakeHost(
    true,
    log.map(event => [event])
  ).open()
  const sizes: number[] = []
  const stage = host.stageRestoreIds
  host.stageRestoreIds = (id, epoch, ids, progress) => {
    sizes.push(serialize(progress).byteLength)
    stage(id, epoch, ids, progress)
  }
  const head = await extendTurnIndex(host, sessionId, {
    repairRestoreIndex: true,
    name: (_provider, model) => unreadModelName(model)
  })
  expect(head.restoreIdPositions).toBe('history-rows')
  expect(sizes.length).toBeGreaterThan(5)
  expect(Math.max(...sizes)).toBeLessThan(256)
  expect(host.readRestoreIdsProgress(sessionId)).toMatchObject({
    cursor: log.length
  })
})
