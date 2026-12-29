import { createId } from '../events/id.js'
import { unreadModelName } from '../events/model-name.js'
import type {
  CommandRequestData,
  LogEntry,
  RestoreResult
} from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import {
  type ChangeDiagnostic,
  measureChange,
  measureChangeAsync
} from '../host/change/diagnostic.js'
import type { createKeeperHost } from '../host/host.js'
import { timeSlice } from '../host/time-slice.js'
import { formatHandoff, formatHandoffInSteps } from './format-handoff.js'
import { Handoff } from './handoff.js'
import {
  conversationChange,
  createHistoryProjection,
  projectHistory
} from './history.js'
import { prefixReplacement } from './replacement.js'
import { inTurnRange, resolvePivotIndexInSteps, turnEventIds } from './slice.js'
import { TurnIndex } from './turn-index.js'
import {
  type ConversationPart,
  type PreparedTurns,
  turnsFromEntries,
  turnsFromEntriesInSteps
} from './turns.js'
import { finishWork, finishWorkInSlices, sliceWork } from './work.js'

/**
 * What `restoreTo()` takes.
 *
 * @useDeclaredType
 */
export type RestoreInput = Omit<CommandRequestData['restore'], 'target'> & {
  sessionId: string
  commandId?: string
  at: CommandRequestData['restore']['target']
}

type RestoredEntry = Extract<LogEntry, { type: 'session.restored' }>

export const restoreResultOf = (entry: RestoredEntry): RestoreResult => ({
  restorationId: entry.restorationId,
  pivotTurn: entry.pivotTurn,
  keptTurnIds: entry.keptTurnIds,
  discardedTurns: entry.discardedTurns,
  discardedTurnIds: entry.discardedTurnIds,
  discardedEventIds: entry.discardedEventIds,
  restoredMessageText: entry.restoredMessageText,
  bindingId: entry.toBindingId,
  nativePrefix: entry.nativePrefix
})

/** The baseline used Object.values: array indices first, then first-seen string keys. */
function* orderedDiscardedIds(
  indices: number[],
  otherIds: string[]
): Generator<void, string[]> {
  if (indices.length === 0) return otherIds
  // Sort the 32-bit indices by byte so even a large numeric group can yield.
  for (let shift = 0; indices.length > 1 && shift < 32; shift += 8) {
    const buckets = Array.from({ length: 256 }, (): number[] => [])
    for (const index of indices) {
      buckets[(index >>> shift) & 255]!.push(index)
      yield
    }
    let position = 0
    for (const bucket of buckets)
      for (const index of bucket) {
        indices[position++] = index
        yield
      }
  }
  const ordered: string[] = []
  for (const index of indices) {
    ordered.push(String(index))
    yield
  }
  for (const id of otherIds) {
    ordered.push(id)
    yield
  }
  return ordered
}

/** Collect the public cut in saved order. Planning never writes to the store. */
function* restoreCut(
  input: RestoreInput,
  log: readonly LogEntry[],
  { byId, positions, index, visibleTurns }: PreparedTurns,
  throughEventId: string | undefined
) {
  if (throughEventId === undefined)
    throw new HyperFailure(
      'invalid-request',
      'The session has no turns to restore.',
      { sessionId: input.sessionId }
    )
  const pivotIndex = yield* resolvePivotIndexInSteps(
    visibleTurns,
    byId,
    input.at,
    input.sessionId
  )
  const pivotItem = visibleTurns[pivotIndex]
  if (pivotItem?.kind !== 'turn')
    throw new HyperFailure(
      'invalid-request',
      'The target turn or message could not be found in the active conversation.',
      { sessionId: input.sessionId }
    )
  const youEntry =
    pivotItem.turn.you === null ? undefined : byId.get(pivotItem.turn.you)
  const restoredMessageText =
    youEntry?.type === 'message.user' ? youEntry.text : ''
  const keptTurnIds: RestoredEntry['keptTurnIds'] = []
  const discardedTurnIds: RestoredEntry['discardedTurnIds'] = []
  for (const [position, item] of visibleTurns.entries()) {
    const ids = position < pivotIndex ? keptTurnIds : discardedTurnIds
    if (item.kind === 'turn') ids.push(item.turn.id)
    else
      for (const id of item.compaction.collapsedTurnIds) {
        ids.push(id)
        yield
      }
    yield
  }
  const firstDiscarded = discardedTurnIds[0]
  const lastDiscarded = discardedTurnIds.at(-1)
  if (firstDiscarded === undefined || lastDiscarded === undefined)
    throw new HyperFailure(
      'invalid-request',
      'There are no turns to discard in the requested range.',
      { sessionId: input.sessionId }
    )
  const discardedIds = new Set<typeof firstDiscarded>()
  for (const id of discardedTurnIds) {
    discardedIds.add(id)
    yield
  }
  const pivotPosition = positions.get(pivotItem.turn.started) ?? 0
  const keptEventIds = new Set<string>()
  // The original dedupe used an ordinary object, including its inherited keys.
  const discarded: Record<string, true> = {}
  const indices: number[] = []
  const otherIds: string[] = []
  const discard = (id: string) => {
    if (discarded[id]) return
    discarded[id] = true
    const index = Number(id)
    if (
      Number.isInteger(index) &&
      index >= 0 &&
      index < 0xffff_ffff &&
      String(index) === id
    )
      indices.push(index)
    else otherIds.push(id)
  }
  for (const item of index.items) {
    if (inTurnRange(item, discardedIds, position => position >= pivotPosition))
      discard(item.item.id)
    else keptEventIds.add(item.item.id)
    yield
  }
  for (let position = pivotIndex; position < visibleTurns.length; position++) {
    const item = visibleTurns[position]!
    const ids =
      item.kind === 'turn'
        ? turnEventIds(item.turn, log, positions)
        : [item.compaction.id]
    for (const id of ids) {
      if (id !== undefined && !keptEventIds.has(id)) discard(id)
      yield
    }
  }
  return {
    throughEventId,
    pivotTurn: pivotItem.turn.id,
    keptTurnIds,
    keptLastItem: visibleTurns[pivotIndex - 1],
    discardedTurns: { from: firstDiscarded, to: lastDiscarded },
    discardedTurnIds,
    discardedEventIds: yield* orderedDiscardedIds(indices, otherIds),
    restoredMessageText
  }
}

const handoffDefinition = { providerId: '', settings: {} }
const nameHandoffModel = (_provider: string, model: string) =>
  unreadModelName(model)

/** A cut in saved history only. The host revalidates the source before moving it. */
export const planRestore = (
  input: RestoreInput,
  log: readonly LogEntry[],
  initialBindingId: string | null
) => {
  const index = TurnIndex.build(log, initialBindingId)
  const prepared = {
    byId: new Map(log.map(entry => [entry.id, entry])),
    positions: new Map(log.map((entry, index) => [entry.id, index])),
    index,
    visibleTurns: TurnIndex.activeItems(log, { index })
  }
  const cut = finishWork(restoreCut(input, log, prepared, Handoff.through(log)))
  return {
    ...cut,
    handoff:
      cut.keptLastItem === undefined
        ? null
        : formatHandoff([
            ...turnsFromEntries(
              log,
              initialBindingId,
              handoffDefinition,
              { sessionId: input.sessionId },
              nameHandoffModel,
              false,
              { above: cut.pivotTurn }
            )
          ]).text
  }
}

export type RestoreHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'historySnapshot'
  | 'historyPages'
  | 'replaceConversation'
  | 'getConversationReplacement'
  | 'continueConversationReplacement'
>

type Snapshot = ReturnType<RestoreHost['historySnapshot']>

const recheckRestore = async (
  host: RestoreHost,
  source: Snapshot,
  throughEventId: string,
  signal?: AbortSignal
) => {
  signal?.throwIfAborted()
  const sessionId = source.sessionId
  const current = host.historySnapshot(sessionId)
  if (current.version !== source.version) {
    if (current.definition.incarnation !== source.definition.incarnation)
      throw new HyperFailure('invalid-request', Handoff.staleMessage, {
        refusal: 'stale-handoff',
        sessionId
      })
    const projection = createHistoryProjection()
    const slice = timeSlice()
    let through: string | undefined
    for (const entries of host.historyPages(current, { raw: false })) {
      signal?.throwIfAborted()
      const part = projectHistory(
        sessionId,
        { ...current, entries },
        projection
      )
      through = Handoff.through(part.entries) ?? through
      await slice()
    }
    signal?.throwIfAborted()
    if (through !== throughEventId)
      throw new HyperFailure('invalid-request', Handoff.staleMessage, {
        refusal: 'stale-handoff',
        sessionId
      })
  }
  return {
    incarnation: current.definition.incarnation,
    historyRevision: current.historyRevision
  }
}

export const restoreTo = async (
  host: RestoreHost,
  input: RestoreInput,
  options: {
    canDeliverHandoff?: (providerId: string) => boolean
    diagnostic?: ChangeDiagnostic | undefined
    signal?: AbortSignal | undefined
  } = {}
): Promise<RestoreResult> => {
  const sessionId = input.sessionId as SessionId
  const operationId = input.commandId ?? createId()
  const fingerprint = JSON.stringify([
    'restore',
    'messageId' in input.at
      ? ['message', input.at.messageId]
      : ['turn', input.at.turnId],
    ...(input.handoff === undefined ? [] : [input.handoff])
  ])
  const replacement = prefixReplacement(
    host,
    sessionId,
    operationId,
    fingerprint,
    'session.restored',
    options.diagnostic
  )
  const replayed = await measureChangeAsync(
    options.diagnostic,
    'operation-lookup',
    replacement.replay
  )
  if (replayed !== undefined) return restoreResultOf(replayed)

  const source = measureChange(options.diagnostic, 'snapshot', () =>
    host.historySnapshot(sessionId)
  )
  const budget = sliceWork(options.signal)
  const slice = timeSlice()
  const log: LogEntry[] = []
  const byId = new Map<string, LogEntry>()
  const positions = new Map<string, number>()
  const projection = createHistoryProjection()
  let initialBindingId: string = source.definition.incarnation
  let builder: ReturnType<typeof TurnIndex.builder> | undefined
  let throughEventId: string | undefined
  await measureChangeAsync(
    options.diagnostic,
    'read-project-history',
    async () => {
      for (const entries of host.historyPages(source, { raw: false })) {
        options.signal?.throwIfAborted()
        const part = projectHistory(
          sessionId,
          { ...source, entries },
          projection
        )
        if (builder === undefined && entries.length > 0) {
          initialBindingId = part.initialBindingId
          builder = TurnIndex.builder(initialBindingId)
        }
        for (const entry of part.entries) {
          byId.set(entry.id, entry)
          positions.set(entry.id, log.length)
          log.push(entry)
          const work = builder?.pushInSteps(entry)
          if (work !== undefined) await finishWorkInSlices(work, budget)
          const pause = budget()
          if (pause !== undefined) await pause
        }
        throughEventId = Handoff.through(part.entries) ?? throughEventId
        await slice()
      }
    }
  )
  const { prepared, plan } = await measureChangeAsync(
    options.diagnostic,
    'plan-restore',
    async () => {
      const index = await finishWorkInSlices(
        (builder ?? TurnIndex.builder(initialBindingId)).finishInSteps(),
        budget
      )
      const visibleTurns = await finishWorkInSlices(
        TurnIndex.activeItemsInSteps(log, index),
        budget
      )
      const prepared = { byId, positions, index, visibleTurns }
      const plan = await finishWorkInSlices(
        restoreCut(input, log, prepared, throughEventId),
        budget
      )
      return { prepared, plan }
    }
  )
  const { definition } = source
  const bindingId = projection.bindingId ?? initialBindingId
  const last = plan.keptLastItem
  const point =
    last?.kind === 'turn' &&
    last.turn.bindingId === bindingId &&
    last.turn.vendorTurnId !== null &&
    source.resume !== undefined
      ? { kind: 'through-turn' as const, turnId: last.turn.vendorTurnId }
      : undefined
  const restored = await replacement.apply(point, async (id, mode) => {
    let handoff = input.handoff ?? null
    if (
      mode.kind === 'fresh' &&
      input.handoff === undefined &&
      plan.keptLastItem !== undefined
    )
      handoff = await measureChangeAsync(
        options.diagnostic,
        'generate-handoff',
        async () => {
          const parts: ConversationPart[] = []
          for (const part of turnsFromEntriesInSteps(
            log,
            initialBindingId,
            handoffDefinition,
            { sessionId: input.sessionId },
            nameHandoffModel,
            false,
            { above: plan.pivotTurn },
            undefined,
            prepared
          )) {
            if (part !== undefined) parts.push(part)
            const pause = budget()
            if (pause !== undefined) await pause
          }
          return (await finishWorkInSlices(formatHandoffInSteps(parts), budget))
            .text
        }
      )
    if (
      handoff !== null &&
      options.canDeliverHandoff?.(definition.providerId) === false
    )
      throw unsupportedByProvider(
        definition.providerId,
        'handoff',
        'The target provider cannot deliver a handoff.',
        sessionId
      )
    const marker: RestoredEntry = {
      formatVersion: 1,
      id: createId(),
      sessionId,
      at: Date.now(),
      type: 'session.restored',
      restorationId: createId(),
      pivotTurn: plan.pivotTurn,
      keptTurnIds: plan.keptTurnIds,
      discardedTurns: plan.discardedTurns,
      discardedTurnIds: plan.discardedTurnIds,
      discardedEventIds: plan.discardedEventIds,
      restoredMessageText: plan.restoredMessageText,
      handoff,
      fromBindingId: bindingId,
      toBindingId: createId(),
      nativePrefix: mode.kind === 'fork'
    }
    return {
      marker,
      input: {
        sessionId,
        operationId: id,
        expected: await measureChangeAsync(
          options.diagnostic,
          'recheck-source',
          () =>
            recheckRestore(host, source, plan.throughEventId, options.signal)
        ),
        mode,
        historyChange: conversationChange(id, fingerprint, marker),
        ...(handoff === null
          ? {}
          : {
              firstPrompt: {
                text: handoff
              }
            })
      }
    }
  })
  return restoreResultOf(restored)
}
