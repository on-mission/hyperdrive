import { unique } from 'radash'
import { createId } from '../events/id.js'
import { unreadModelName } from '../events/model-name.js'
import type {
  CommandRequestData,
  LogEntry,
  RestoreResult
} from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { formatHandoff } from './format-handoff.js'
import { Handoff } from './handoff.js'
import {
  conversationChange,
  projectHistory,
  sameHistoryAfterFork
} from './history.js'
import { prefixReplacement } from './replacement.js'
import { extractTurnData, inTurnRange, resolvePivotIndex } from './slice.js'
import { TurnIndex } from './turn-index.js'
import { turnsFromEntries } from './turns.js'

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

/** A cut in saved history only. The host revalidates the source before moving it. */
export const planRestore = (
  input: RestoreInput,
  log: readonly LogEntry[],
  initialBindingId: string | null
) => {
  const throughEventId = Handoff.through(log)
  if (throughEventId === undefined)
    throw new HyperFailure(
      'invalid-request',
      'The session has no turns to restore.',
      { sessionId: input.sessionId }
    )

  const byId = new Map(log.map(entry => [entry.id, entry]))
  const positions = new Map(log.map((entry, index) => [entry.id, index]))
  const index = TurnIndex.build(log, initialBindingId)
  const items = TurnIndex.activeItems(log, { index })
  const pivotIndex = resolvePivotIndex(items, byId, input.at, input.sessionId)
  const pivotItem = items[pivotIndex]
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

  const keptItems = items.slice(0, pivotIndex)
  const discardedItems = items.slice(pivotIndex)
  const keptTurnIds = keptItems.flatMap(item =>
    item.kind === 'turn' ? [item.turn.id] : item.compaction.collapsedTurnIds
  )
  const discardedTurnIds = discardedItems.flatMap(item =>
    item.kind === 'turn' ? [item.turn.id] : item.compaction.collapsedTurnIds
  )
  const discardedIds = new Set(discardedTurnIds)
  const pivotPosition = positions.get(pivotItem.turn.started) ?? 0
  const isDiscarded = (item: (typeof index.items)[number]): boolean =>
    inTurnRange(item, discardedIds, position => position >= pivotPosition)
  const keptConversation = index.items.filter(item => !isDiscarded(item))
  const keptEventIds = new Set(keptConversation.map(({ item }) => item.id))
  const firstDiscarded = discardedTurnIds[0]
  const lastDiscarded = discardedTurnIds.at(-1)
  if (firstDiscarded === undefined || lastDiscarded === undefined)
    throw new HyperFailure(
      'invalid-request',
      'There are no turns to discard in the requested range.',
      { sessionId: input.sessionId }
    )
  const discardedEventIds = unique([
    ...index.items.filter(isDiscarded).map(({ item }) => item.id),
    ...discardedItems
      .flatMap(item =>
        item.kind === 'turn'
          ? extractTurnData(item.turn, log, positions).eventIds
          : [item.compaction.id]
      )
      .filter(id => !keptEventIds.has(id))
  ])

  return {
    throughEventId,
    pivotTurn: pivotItem.turn.id,
    keptTurnIds,
    keptLastItem: keptItems.at(-1),
    discardedTurns: { from: firstDiscarded, to: lastDiscarded },
    discardedTurnIds,
    discardedEventIds,
    restoredMessageText,
    handoff:
      keptItems.length === 0
        ? null
        : formatHandoff([
            ...turnsFromEntries(
              log,
              initialBindingId,
              { providerId: '', settings: {} },
              { sessionId: input.sessionId },
              (_provider, model) => unreadModelName(model),
              false,
              { above: pivotItem.turn.id }
            )
          ]).text
  }
}

export type RestoreHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'readHistory'
  | 'replaceConversation'
  | 'getConversationReplacement'
  | 'continueConversationReplacement'
>

export const restoreTo = async (
  host: RestoreHost,
  input: RestoreInput,
  options: { canDeliverHandoff?: (providerId: string) => boolean } = {}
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
    'session.restored'
  )
  const replayed = await replacement.replay()
  if (replayed !== undefined) return restoreResultOf(replayed)

  const view = projectHistory(
    sessionId,
    host.readHistory({ sessionId, raw: false })
  )
  const plan = planRestore(input, view.entries, view.initialBindingId)
  const { expected, bindingId, definition } = view
  const last = plan.keptLastItem
  const point =
    last?.kind === 'turn' &&
    last.turn.bindingId === bindingId &&
    last.turn.vendorTurnId !== null &&
    view.resume !== undefined
      ? { kind: 'through-turn' as const, turnId: last.turn.vendorTurnId }
      : undefined
  const restored = await replacement.apply(point, (id, mode) => {
    const handoff =
      input.handoff ?? (mode.kind === 'fork' ? null : plan.handoff)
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
        expected: sameHistoryAfterFork(
          host,
          sessionId,
          expected,
          plan.throughEventId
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
