import { createId } from '../events/id.js'
import { unreadModelName } from '../events/model-name.js'
import type {
  CommandRequestData,
  LogEntry,
  RestoreResult
} from '../events/schema.js'
import type { TurnId } from '../events/turn-id.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import {
  type ChangeDiagnostic,
  measureChange,
  measureChangeAsync
} from '../host/change/diagnostic.js'
import type { createKeeperHost } from '../host/host.js'
import { timeSlice } from '../host/time-slice.js'
import { activeHandoff, activeParts, activeStartInSteps } from './active.js'
import { formatHandoffInSteps } from './format-handoff.js'
import { Handoff } from './handoff.js'
import {
  conversationChange,
  createHistoryProjection,
  projectHistory,
  readOneEpoch,
  recheckHistory,
  type SnapshotRead
} from './history.js'
import { handoffParts, prepareTurns } from './prepared-turns.js'
import { prefixReplacement } from './replacement.js'
import { inTurnRange, resolvePivotIndexInSteps, turnEventIds } from './slice.js'
import { TurnIndex } from './turn-index.js'
import {
  maxRestoreOverlayWindow,
  readTurnWindow,
  restoreTurnIndex,
  turnOfMessage
} from './turn-index-cache.js'
import { type PreparedTurns, turnsFromEntriesInSteps } from './turns.js'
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
  throughEventId: string | undefined,
  offset = 0,
  keptTurnIds: RestoredEntry['keptTurnIds'] = [],
  checkPrefix?: string[]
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
        ? turnEventIds(item.turn, log, positions, offset)
        : [item.compaction.id]
    for (const id of ids) {
      if (id !== undefined && !keptEventIds.has(id) && !discarded[id]) {
        checkPrefix?.push(id)
        discard(id)
      }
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
        : finishWork(
            formatHandoffInSteps(
              activeParts(
                [
                  ...turnsFromEntriesInSteps(
                    log,
                    initialBindingId,
                    handoffDefinition,
                    { sessionId: input.sessionId, toolDetails: true },
                    nameHandoffModel,
                    false,
                    { above: cut.pivotTurn }
                  )
                ].filter(part => part !== undefined),
                finishWork(
                  activeStartInSteps(
                    { entries: log, unconfirmed: new Set() },
                    prepared,
                    { above: cut.pivotTurn }
                  )
                )
              )
            )
          ).text
  }
}

export type RestoreHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'historySnapshot'
  | 'historyPages'
  | 'guardHistoryEpoch'
  | 'prepareHistory'
  | 'replaceConversation'
  | 'getConversationReplacement'
  | 'continueConversationReplacement'
> &
  Partial<
    Pick<
      ReturnType<typeof createKeeperHost>,
      | 'readTurnIndexRow'
      | 'saveTurnIndex'
      | 'hasRestorePrefixIds'
      | 'readRestoreIdsProgress'
      | 'fitsActiveDisplayRange'
    >
  >

type RequestTurnIndex = (
  sessionId: SessionId,
  rebuild?: boolean,
  checkpoint?: number
) => void

const indexedHost = (
  host: RestoreHost,
  requestTurnIndex?: RequestTurnIndex
) => {
  const { readTurnIndexRow, saveTurnIndex, hasRestorePrefixIds } = host
  if (readTurnIndexRow === undefined || saveTurnIndex === undefined)
    return undefined
  return {
    ...host,
    readTurnIndexRow,
    saveTurnIndex,
    hasRestorePrefixIds,
    requestTurnIndex: (...args: Parameters<RequestTurnIndex>) =>
      requestTurnIndex?.(...args)
  }
}

const indexedRestore = async (
  host: NonNullable<ReturnType<typeof indexedHost>>,
  input: RestoreInput,
  at: SnapshotRead,
  budget: ReturnType<typeof sliceWork>,
  miss: (reason: string) => undefined,
  indexed: (path: 'exact' | 'overlay') => void,
  coverage: (published: number | null, proof: number | null) => void,
  signal?: AbortSignal,
  repair?: () => void
) => {
  const preparedHead = await restoreTurnIndex(
    host,
    at,
    {
      name: nameHandoffModel,
      ...(signal === undefined ? {} : { signal })
    },
    miss,
    coverage
  ).catch(error => {
    at.check()
    signal?.throwIfAborted()
    if (error instanceof HyperFailure && error.kind === 'cancelled') throw error
    repair?.()
    return miss('overlay-read-failed')
  })
  if (preparedHead === undefined) return undefined
  const { head, proofThrough, overlay } = preparedHead
  indexed(overlay ? 'overlay' : 'exact')
  // The full visibility fold resolves repeated starts to the last turn with
  // that entry ID. A suffix cannot establish the earlier occurrence's pivot
  // position, so use the full resolver for such histories.
  if (!overlay) {
    const starts = new Set<string | undefined>()
    for (const turn of head.turns) {
      if (starts.has(turn.startId)) return miss('duplicate-turn-start')
      starts.add(turn.startId)
      const pause = budget()
      if (pause !== undefined) await pause
    }
  }
  if (
    'messageId' in input.at &&
    head.restoreAmbiguousMessages.includes(input.at.messageId)
  )
    return miss('ambiguous-message')
  const pivot =
    'turnId' in input.at
      ? input.at.turnId
      : turnOfMessage(head, input.at.messageId)
  if (pivot === undefined || !head.turns.some(span => span.id === pivot))
    return miss('pivot-not-indexed')
  const options = {
    name: nameHandoffModel,
    at,
    head,
    restore: true,
    ...(signal === undefined ? {} : { signal })
  }
  let windowMiss: string | undefined
  const window = await readTurnWindow(
    host,
    input.sessionId,
    { fromTurn: pivot },
    {
      ...options,
      restoreProofThrough: proofThrough,
      ...(overlay ? { maxRestoreRows: maxRestoreOverlayWindow } : {}),
      restoreMiss: reason => {
        windowMiss = reason
        return undefined
      }
    }
  ).catch(error => {
    at.check()
    signal?.throwIfAborted()
    if (error instanceof HyperFailure && error.kind === 'cancelled') throw error
    windowMiss = 'window-read-failed'
    return undefined
  })
  if (window === undefined) {
    if (
      windowMiss !== 'overlay-window-budget' &&
      windowMiss !== 'overlay-window-checkpoint-missing'
    )
      repair?.()
    return miss(windowMiss ?? 'window-unavailable')
  }
  if (
    !window.coversEnd ||
    ((overlay || head.tailBindingId === undefined) &&
      window.cursor !== head.cursor)
  )
    return miss('window-tail-incomplete')
  if (
    window.offset > 0 &&
    (window.checkpointCursor === null ||
      proofThrough === null ||
      window.checkpointCursor > proofThrough)
  ) {
    repair?.()
    return miss('prefix-id-proof-incomplete')
  }
  const prepared = await prepareTurns(
    window.entries,
    window.initialBindingId,
    budget,
    window
  )
  const pivotIndex = prepared.visibleTurns.findIndex(
    item => item.kind === 'turn' && item.turn.id === pivot
  )
  const selected = prepared.visibleTurns[pivotIndex]
  if (selected?.kind !== 'turn' || selected.turn.completed === null)
    return miss('pivot-not-visible-or-completed')
  // Compare the window's visible suffix with the published order. Cuts
  // wholly before the checkpoint contribute IDs without replaying their bodies.
  const prefix: TurnId[] = []
  const prefixLength = head.restoreItems.length - prepared.visibleTurns.length
  if (prefixLength < 0) return miss('window-visibility-mismatch')
  for (const [index, expected] of head.restoreItems.entries()) {
    if (index < prefixLength) {
      for (const id of expected.turnIds) {
        prefix.push(id)
        const pause = budget()
        if (pause !== undefined) await pause
      }
    } else {
      const actual = prepared.visibleTurns[index - prefixLength]
      if (actual?.kind === 'turn') {
        if (expected.kind !== 'turn' || actual.turn.id !== expected.turnIds[0])
          return miss('window-visibility-mismatch')
      } else if (
        actual?.kind !== 'compaction' ||
        expected.kind !== 'compaction' ||
        actual.compaction.id !== expected.id
      )
        return miss('window-visibility-mismatch')
    }
    const pause = budget()
    if (pause !== undefined) await pause
  }
  // If the pivot was selected through a message, check the same message
  // ownership the whole cut uses. A stale alias must never select a turn.
  if ('messageId' in input.at) {
    const { messageId } = input.at
    if (
      !(selected.turn.batchMessages ?? [selected.turn.you]).some(id => {
        const entry = id === null ? undefined : prepared.byId.get(id)
        return (
          entry?.type === 'message.user' &&
          (entry.id === messageId || entry.messageId === messageId)
        )
      })
    )
      return miss('pivot-message-mismatch')
  }
  for (let index = pivotIndex; index < prepared.visibleTurns.length; index++) {
    const item = prepared.visibleTurns[index]!
    if (item.kind !== 'turn') continue
    const { turn } = item
    if (
      !prepared.byId.has(turn.started) ||
      (turn.completed !== null && !prepared.byId.has(turn.completed)) ||
      (turn.batchMessages ?? [turn.you]).some(
        id => id !== null && !prepared.byId.has(id)
      )
    )
      return miss('discarded-turn-incomplete')
    const pause = budget()
    if (pause !== undefined) await pause
  }
  const checkPrefix: string[] | undefined = window.offset > 0 ? [] : undefined
  const plan = await finishWorkInSlices(
    restoreCut(
      { ...input, at: { turnId: pivot } },
      window.entries,
      prepared,
      Handoff.through(window.entries),
      window.offset,
      prefix,
      checkPrefix
    ),
    budget
  )
  if (
    prefixLength > 0 &&
    plan.keptLastItem === undefined &&
    head.restoreItems[prefixLength - 1]?.kind !== 'compaction'
  )
    return miss('retained-turn-missing')
  // A helper occurrence can contribute an ID to a discarded turn without
  // producing a visible item. Re-run the exact cut if it may also be shown
  // in the retained prefix, which the window did not read.
  if (checkPrefix !== undefined && checkPrefix.length > 0) {
    if (
      host.hasRestorePrefixIds === undefined ||
      window.checkpointCursor === null
    )
      return miss('prefix-id-lookup-unavailable')
    const slice = timeSlice()
    try {
      if (
        await host.hasRestorePrefixIds(
          at.view.sessionId,
          at.view.epoch,
          window.checkpointCursor,
          checkPrefix,
          async () => {
            await slice()
            signal?.throwIfAborted()
            at.check()
          }
        )
      )
        return miss('shared-prefix-id')
    } catch (error) {
      signal?.throwIfAborted()
      at.check()
      if (error instanceof HyperFailure && error.kind === 'cancelled')
        throw error
      repair?.()
      return miss('prefix-id-lookup-failed')
    }
  }
  at.check()
  return {
    source: at.view,
    bindingId: head.tailBindingId ?? window.bindingId,
    plan,
    handoff: async (pinned: SnapshotRead) => {
      const active = await activeHandoff(host, pinned, {
        name: nameHandoffModel,
        above: pivot,
        signal
      })
      if (active !== undefined) return active
      const retained = await readTurnWindow(
        host,
        input.sessionId,
        { toTurn: pivot },
        { ...options, at: pinned }
      )
      if (retained === undefined) return undefined
      const range = { above: pivot }
      const prepared = await prepareTurns(
        retained.entries,
        retained.initialBindingId,
        budget,
        retained
      )
      const parts = await handoffParts(
        budget,
        retained.entries,
        retained.initialBindingId,
        handoffDefinition,
        { sessionId: input.sessionId },
        nameHandoffModel,
        false,
        range,
        retained,
        prepared
      )
      const start = await finishWorkInSlices(
        activeStartInSteps(retained, prepared, range),
        budget
      )
      pinned.check()
      return (
        await finishWorkInSlices(
          formatHandoffInSteps(activeParts(parts, start)),
          budget
        )
      ).text
    }
  }
}

export const restoreTo = async (
  host: RestoreHost,
  input: RestoreInput,
  options: {
    canDeliverHandoff?: (providerId: string) => boolean
    requestTurnIndex?: RequestTurnIndex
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

  const budget = sliceWork(options.signal)
  const whole = async (at: SnapshotRead) => {
    const {
      source,
      log,
      unconfirmed,
      byId,
      positions,
      projection,
      initialBindingId,
      builder,
      throughEventId
    } = await measureChangeAsync(
      options.diagnostic,
      'read-project-history',
      async () => {
        const { view: source, check } = at
        const slice = timeSlice()
        const log: LogEntry[] = []
        const unconfirmed = new Set<string>()
        const byId = new Map<string, LogEntry>()
        const positions = new Map<string, number>()
        const projection = createHistoryProjection()
        let initialBindingId: string = source.definition.incarnation
        let builder: ReturnType<typeof TurnIndex.builder> | undefined
        let throughEventId: string | undefined
        for (const entries of host.historyPages(source, { raw: false })) {
          check()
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
          for (const id of part.unconfirmed) unconfirmed.add(id)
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
        return {
          source,
          log,
          unconfirmed,
          byId,
          positions,
          projection,
          initialBindingId,
          builder,
          throughEventId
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
    return {
      source,
      bindingId: projection.bindingId ?? initialBindingId,
      plan,
      handoff: async () => {
        const range = { above: plan.pivotTurn }
        const parts = await handoffParts(
          budget,
          log,
          initialBindingId,
          handoffDefinition,
          { sessionId: input.sessionId },
          nameHandoffModel,
          false,
          range,
          undefined,
          prepared
        )
        const start = await finishWorkInSlices(
          activeStartInSteps({ entries: log, unconfirmed }, prepared, range),
          budget
        )
        return (
          await finishWorkInSlices(
            formatHandoffInSteps(activeParts(parts, start)),
            budget
          )
        ).text
      }
    }
  }
  const indexed = indexedHost(host, options.requestTurnIndex)
  const planAt = async (at: SnapshotRead) => {
    if (indexed !== undefined) {
      let rebuild = false
      let rowsDecoded = 0
      let bytesDecoded = 0
      let publishedCursor: number | null = null
      let restoreProofCursor: number | null = null
      let reason = 'none'
      let path: string = 'none'
      const diagnostic = options.diagnostic
      const measured =
        diagnostic === undefined
          ? indexed
          : {
              ...indexed,
              historyPages(
                view: Parameters<typeof indexed.historyPages>[0],
                options?: Parameters<typeof indexed.historyPages>[1]
              ) {
                return indexed.historyPages(view, {
                  ...options,
                  onDecoded(rows, bytes) {
                    rowsDecoded += rows
                    bytesDecoded += bytes
                  }
                })
              }
            }
      const bounded = await measureChangeAsync(
        diagnostic,
        'read-restore-window',
        () =>
          indexedRestore(
            measured,
            input,
            at,
            budget,
            miss => {
              reason = miss
              return undefined
            },
            used => {
              path = used
            },
            (published, proof) => {
              publishedCursor = published
              restoreProofCursor = proof
            },
            options.signal,
            () => {
              rebuild = true
            }
          ),
        () =>
          `indexPath=${path} publishedCursor=${publishedCursor} restoreProofCursor=${restoreProofCursor} rowsDecoded=${rowsDecoded} bytesDecoded=${bytesDecoded} indexMiss=${reason}`
      )
      if (bounded !== undefined) {
        if (path === 'overlay') options.requestTurnIndex?.(sessionId)
        return bounded
      }
      options.requestTurnIndex?.(sessionId, rebuild)
    }
    return whole(at)
  }
  const {
    source,
    bindingId,
    plan,
    handoff: makeHandoff
  } = await readOneEpoch(
    {
      guardHistoryEpoch: host.guardHistoryEpoch,
      prepareHistory: host.prepareHistory,
      historySnapshot: id =>
        measureChange(options.diagnostic, 'snapshot', () =>
          host.historySnapshot(id)
        )
    },
    sessionId,
    planAt
  )
  const { definition } = source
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
      (plan.keptLastItem !== undefined || plan.keptTurnIds.length > 0)
    )
      handoff = await measureChangeAsync(
        options.diagnostic,
        'generate-handoff',
        () =>
          readOneEpoch(host, sessionId, async at => {
            if (at.view.epoch !== source.epoch)
              await recheckHistory(host, sessionId, source, options.signal)
            // Keep the original admission revision if history appended after
            // planning. The final recheck decides whether it can still apply.
            const pinned = { ...at, view: source }
            return (
              (await makeHandoff(pinned)) ??
              (await (await whole(pinned)).handoff())
            )
          })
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
          () => recheckHistory(host, sessionId, source, options.signal)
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
