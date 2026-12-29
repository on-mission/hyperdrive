import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import { instantSchema, type LogEntry } from '../events/schema.js'
import { unreachable } from '../failure.js'
import { isStaleCompletion, type SessionState } from './session-state.js'

/** When a session's last turn ran, as it stood once the folder was open. */
export const leftAtOpenSchema = z.object({
  sessionId: identifierSchema,
  lastTurn: z.object({
    /** When the turn started: when the message that started it was logged. */
    startedAt: instantSchema,
    /**
     * When its end was logged. After a crash that is the first opening
     * since, and later ones say the same.
     */
    endedAt: instantSchema,
    /** As `turn.completed` has it; null when the turn was not cut off. */
    cutOffAt: instantSchema.nullable()
  })
})

/**
 * When a session's last turn ran, as it stood once the data folder was open.
 *
 * @useDeclaredType
 */
export type LeftAtOpen = z.infer<typeof leftAtOpenSchema>

type LastTurn = LeftAtOpen['lastTurn']

export type LeftAtOpenFold = {
  /** When the message that starts the next turn was logged. */
  startingAt: number | null
  /** When the open turn started. */
  openSince: number | null
  lastTurn: LastTurn | null
}

export const emptyLeftAtOpen: LeftAtOpenFold = {
  startingAt: null,
  openSince: null,
  lastTurn: null
}

export const applyLeftAtOpen = (
  left: LeftAtOpenFold,
  record: SessionState,
  entry: LogEntry
): LeftAtOpenFold => {
  switch (entry.type) {
    // The turn starts here. One a crash caught before it opened is opened
    // and ended by the next opening, which is not when it started.
    // A message the harness took from elsewhere (sentBy) arrives inside the
    // turn it started, so it starts nothing.
    case 'message.user':
      return entry.steer || entry.sentBy !== undefined
        ? left
        : { ...left, startingAt: entry.at }
    case 'turn.started':
      return {
        ...left,
        startingAt: null,
        openSince: left.startingAt ?? entry.at
      }
    case 'turn.completed':
      // An end with no turn open, such as a repeated one, ends nothing.
      return isStaleCompletion(record, entry) ||
        (left.openSince === null && left.startingAt === null)
        ? left
        : {
            // Ending an open turn leaves a message already logged for the next.
            startingAt: left.openSince === null ? null : left.startingAt,
            openSince: null,
            lastTurn: {
              startedAt: left.openSince ?? left.startingAt ?? entry.at,
              endedAt: entry.at,
              cutOffAt: ('cutOffAt' in entry ? entry.cutOffAt : null) ?? null
            }
          }
    // A start that failed opened no turn.
    case 'session.state':
      return entry.state === 'idle' || entry.state === 'failed'
        ? { ...left, startingAt: null }
        : left
    case 'session.started':
    case 'session.forked':
    case 'session.compacted':
    case 'session.restored':
    case 'session.rebound':
    case 'session.switched':
    case 'session.handoff':
    case 'session.selection':
    case 'plan':
    case 'message.queued':
    case 'message.held':
    case 'message.released':
    case 'command':
    case 'message.handover':
    case 'message.resolved':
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
    case 'turn.confirmed':
    case 'limits':
    case 'work.changed':
    case 'work.ended':
    case 'raw':
      return left
    default:
      return unreachable(entry)
  }
}

/**
 * Follows each session's log while the data folder opens, what opening
 * itself writes included, and keeps what it says once the session is open.
 */
export const createLeftAtOpen = () => {
  const folds = new Map<string, LeftAtOpenFold>()
  const views: LeftAtOpen[] = []
  return {
    remember(sessionId: string, fold: LeftAtOpenFold | undefined): void {
      if (
        fold === undefined ||
        fold.openSince !== null ||
        fold.startingAt !== null ||
        fold.lastTurn === null
      )
        return
      views.push({ sessionId, lastTurn: fold.lastTurn })
    },
    begin: (sessionId: string): void => {
      folds.set(sessionId, emptyLeftAtOpen)
    },
    /** With the record as it stood before the entry. Nothing after `seal`. */
    apply: (record: SessionState, entry: LogEntry): void => {
      const fold = folds.get(record.sessionId)
      if (fold === undefined) return
      folds.set(record.sessionId, applyLeftAtOpen(fold, record, entry))
    },
    seal: (sessionId: string): void => {
      const fold = folds.get(sessionId)
      folds.delete(sessionId)
      // A turn is running, so the one before it says nothing about now.
      if (fold === undefined || fold.openSince !== null) return
      if (fold.startingAt !== null || fold.lastTurn === null) return
      views.push({ sessionId, lastTurn: fold.lastTurn })
    },
    /** For a session that can't be read: it has no say. */
    discard: (sessionId: string): void => {
      folds.delete(sessionId)
    },
    list: (): readonly LeftAtOpen[] => structuredClone(views)
  }
}
