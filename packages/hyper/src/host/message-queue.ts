import type { OutgoingText } from '../events/outgoing-text.js'
import type { LogEntry } from '../events/schema.js'
import type { SessionView } from '../events/session-types.js'
import { unreachable } from '../failure.js'

/** A queue selection journaled before its shared prompt is submitted. */
export type QueuedBatch = {
  commandId: string
  messageIds: readonly string[]
}

/** A durably accepted message whose delivery is unresolved. */
export type QueuedMessage = OutgoingText & {
  messageId: string
  actNow?: true
  batch?: QueuedBatch | undefined
  handover:
    | { state: 'none' }
    /** A provider was given it, and no outcome is logged yet. */
    | { state: 'handed-over'; turnId?: string }
    /** The provider said the vendor did not take it, in this turn. */
    | { state: 'missed'; turnId: string | null; refusalCode?: string }
}

/**
 * One session's waiting messages and what holds them, all of it read from
 * the log, so a reopened session holds what it held before.
 */
export type MessageQueue = {
  queued: readonly QueuedMessage[]
  /** Resolved `unknown`; the vendor may still show it took one. */
  unknown: readonly string[]
  /** Optional in summaries saved before the batch format was introduced. */
  unknownBatchMembers?: readonly QueuedMessage[]
  /** A turn was stopped. The next send releases it. */
  stopped: boolean
  /**
   * Waiting since before the data folder was opened, since a message could
   * not be started, or since a turn ended at a usage limit. The next message
   * from anyone releases it.
   */
  parked: boolean
  /** The act-now sends begun since the hold. One sent before can't end it. */
  // Stored key; rename with the next real format migration.
  personSends: readonly string[]
  /** How many Stops the log holds: one more for each `message.held`. */
  stopCount: number
  /** How many holds the log has released: one more for each `message.released`. */
  releaseCount: number
  /** For each queued send not yet resolved: `stopCount` when its intent was written. */
  intentStops: Readonly<Record<string, number>>
}

export const queuedMessagesMax = 100

export const emptyMessageQueue: MessageQueue = {
  queued: [],
  unknown: [],
  unknownBatchMembers: [],
  stopped: false,
  parked: false,
  personSends: [],
  stopCount: 0,
  releaseCount: 0,
  intentStops: {}
}

/** Finish a hand-over before admitting another queued message. */
export const nextQueuedMessage = (
  queue: MessageQueue
): QueuedMessage | undefined =>
  queue.queued.find(message => message.handover.state === 'handed-over') ??
  queue.queued.find(message => message.actNow) ??
  queue.queued[0]

export type QueueDecision =
  | { kind: 'wait' }
  | { kind: 'start'; message: QueuedMessage }

/**
 * What to do with the oldest waiting message: start it when the session is
 * idle, else wait. `actNowSending` is true from the moment a send that acts
 * now begins until it settles, so it goes first and two starts can't race.
 * `stopping` is true while a Stop is in flight, so a released queue waits
 * for the dying turn to end.
 */
export const nextDelivery = (
  queue: MessageQueue,
  record: Pick<SessionView, 'state' | 'pendingQuestionId' | 'activeTurnId'> & {
    openApprovalIds: readonly string[]
  },
  actNowSending: boolean,
  stopping = false
): QueueDecision => {
  const message = nextQueuedMessage(queue)
  const held =
    queue.parked ||
    queue.stopped ||
    actNowSending ||
    stopping ||
    (record.pendingQuestionId !== null && message?.actNow !== true)
  if (message === undefined || held) return { kind: 'wait' }
  const { handover } = message
  if (handover.state === 'handed-over') return { kind: 'wait' }
  if (message.actNow) return { kind: 'start', message }
  // An ordinary queued message starts a turn of its own.
  return record.state !== 'working' && record.openApprovalIds.length === 0
    ? { kind: 'start', message }
    : { kind: 'wait' }
}

/** Whether this steer's echo is the proof a queued message still lacks. */
export const awaitsEcho = (queue: MessageQueue, messageId: string): boolean =>
  queue.unknown.includes(messageId) ||
  queue.queued.some(message => message.messageId === messageId)

export const isHeld = (queue: MessageQueue): boolean =>
  queue.stopped || queue.parked

/**
 * Whether the consumer asking again for queued send `messageId` may let go of
 * a hold: no Stop came after its intent, and its message is still waiting (or
 * not yet queued, after a crash between intent and queue).
 */
export const retryMayRelease = (
  queue: MessageQueue,
  messageId: string,
  queuedInLog: boolean
): boolean =>
  queue.intentStops[messageId] === queue.stopCount &&
  (!queuedInLog || queue.queued.some(item => item.messageId === messageId))

const withoutIntent = (
  queue: MessageQueue,
  messageId: string
): MessageQueue => {
  if (!(messageId in queue.intentStops)) return queue
  const { [messageId]: _, ...intentStops } = queue.intentStops
  return { ...queue, intentStops }
}

/** What a send's intent or result does to a held queue. */
const applySendCommand = (
  queue: MessageQueue,
  entry: Extract<LogEntry, { type: 'command'; command: 'send' }>
): MessageQueue => {
  if (!isHeld(queue)) return queue
  if (entry.state === 'intent') {
    return entry.queue === false
      ? { ...queue, personSends: [...queue.personSends, entry.commandId] }
      : queue
  }
  // Their message was taken: as an answer, into a turn, or as a new one.
  return entry.outcome === undefined &&
    entry.result !== undefined &&
    entry.result !== 'queued' &&
    queue.personSends.includes(entry.commandId)
    ? { ...queue, stopped: false, parked: false, personSends: [] }
    : queue
}

export const applyQueueEntry = (
  queue: MessageQueue,
  entry: LogEntry
): MessageQueue => {
  switch (entry.type) {
    case 'message.queued':
      return {
        ...queue,
        parked: false,
        queued: [
          ...queue.queued,
          {
            messageId: entry.messageId,
            text: entry.text,
            ...(entry.actNow === true ? { actNow: true as const } : {}),
            ...(entry.images === undefined ? {} : { images: entry.images }),
            ...(entry.metadata === undefined
              ? {}
              : { metadata: entry.metadata }),
            ...(entry.kind === undefined ? {} : { kind: entry.kind }),
            handover: { state: 'none' }
          }
        ]
      }
    case 'message.handover':
      return {
        ...queue,
        queued: queue.queued.map(message =>
          (entry.batch?.messageIds.includes(message.messageId) ??
          message.messageId === entry.messageId)
            ? {
                ...message,
                batch: entry.state === 'handed-over' ? entry.batch : undefined,
                handover:
                  entry.state === 'missed'
                    ? {
                        state: 'missed',
                        turnId: entry.turnId ?? null,
                        ...(entry.refusalCode === undefined
                          ? {}
                          : { refusalCode: entry.refusalCode })
                      }
                    : {
                        state: 'handed-over',
                        ...(entry.turnId === undefined
                          ? {}
                          : { turnId: entry.turnId })
                      }
              }
            : message
        )
      }
    case 'message.resolved': {
      const intent = withoutIntent(queue, entry.messageId)
      const current =
        entry.outcome === 'unknown' || intent.unknownBatchMembers === undefined
          ? intent
          : {
              ...intent,
              unknownBatchMembers: intent.unknownBatchMembers.filter(
                message => message.messageId !== entry.messageId
              )
            }
      const queued = current.queued.filter(
        message => message.messageId !== entry.messageId
      )
      const unknown = current.unknown.filter(id => id !== entry.messageId)
      switch (entry.outcome) {
        case 'delivered':
          return { ...current, queued, unknown }
        case 'unknown':
          return {
            ...current,
            queued,
            unknown: [...unknown, entry.messageId],
            unknownBatchMembers: [
              ...(current.unknownBatchMembers ?? []),
              ...current.queued.filter(
                message =>
                  message.messageId === entry.messageId &&
                  message.batch !== undefined
              )
            ]
          }
        // What stopped this one from starting would stop the rest too.
        case 'failed':
          return {
            ...current,
            queued,
            unknown,
            parked: queued.length > 0,
            personSends: []
          }
        default:
          return unreachable(entry)
      }
    }
    case 'message.held':
      return {
        ...queue,
        stopped: true,
        personSends: [],
        stopCount: queue.stopCount + 1
      }
    case 'message.released':
      return {
        ...queue,
        stopped: false,
        parked: false,
        personSends: [],
        releaseCount: queue.releaseCount + 1
      }
    case 'command': {
      if (entry.command !== 'send') return queue
      const tracked =
        entry.state === 'intent'
          ? {
              ...queue,
              intentStops: {
                ...queue.intentStops,
                [entry.commandId]: queue.stopCount
              }
            }
          : queue
      const applied = applySendCommand(tracked, entry)
      return entry.state === 'settled' &&
        !applied.queued.some(message => message.messageId === entry.commandId)
        ? withoutIntent(applied, entry.commandId)
        : applied
    }
    case 'session.forked':
      return emptyMessageQueue
    // The same limit would refuse the waiting messages too.
    case 'turn.completed':
      return entry.outcome === 'failed' &&
        entry.failure?.kind === 'limit-reached' &&
        queue.queued.some(message => message.handover.state !== 'handed-over')
        ? { ...queue, parked: true, personSends: [] }
        : queue
    case 'session.started':
    case 'session.compacted':
    case 'session.restored':
    case 'session.rebound':
    case 'session.switched':
    case 'session.handoff':
    case 'session.selection':
    case 'session.state':
    case 'turn.started':
    case 'turn.confirmed':
    case 'plan':
    case 'message.user':
    case 'text.delta':
    case 'text.completed':
    case 'reasoning.delta':
    case 'reasoning.completed':
    case 'tool.started':
    case 'tool.output':
    case 'tool.completed':
    case 'helper.started':
    case 'helper.completed':
    case 'question':
    case 'question.answered':
    case 'approval.requested':
    case 'approval.resolved':
    case 'error':
    case 'notice':
    case 'compaction.started':
    case 'compaction.finished':
    case 'diagnostic.unmapped':
    case 'usage':
    case 'turn.diff':
    case 'goal.updated':
    case 'goal.cleared':
    case 'limits':
    case 'work.changed':
    case 'work.ended':
    case 'raw':
      return queue
    default:
      return unreachable(entry)
  }
}

/** The queue as a newly opened data folder finds it. */
export const reopenedQueue = (queue: MessageQueue): MessageQueue => ({
  ...queue,
  parked: queue.queued.length > 0,
  personSends: []
})

export type ObservedQueue = {
  queue: MessageQueue
  echoes: Set<string>
}

export const initialObservedQueue = (): ObservedQueue => ({
  queue: emptyMessageQueue,
  echoes: new Set()
})

export const observesQueue = (type: unknown): boolean =>
  type === 'command' ||
  type === 'message.queued' ||
  type === 'message.handover' ||
  type === 'message.resolved' ||
  type === 'message.held' ||
  type === 'message.released' ||
  type === 'message.user' ||
  type === 'turn.completed' ||
  type === 'session.forked'

export const observeQueueEntry = (
  state: ObservedQueue,
  entry: LogEntry
): void => {
  state.queue = applyQueueEntry(state.queue, entry)
  if (entry.type === 'session.forked') state.echoes.clear()
  if (
    entry.type === 'message.user' &&
    entry.steer &&
    entry.unconfirmed !== true &&
    entry.messageId !== undefined &&
    awaitsEcho(state.queue, entry.messageId)
  )
    state.echoes.add(entry.messageId)
  if (entry.type === 'message.resolved' && entry.outcome !== 'unknown')
    state.echoes.delete(entry.messageId)
}
