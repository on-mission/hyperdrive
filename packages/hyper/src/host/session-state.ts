import type { EventEntry, LogEntry } from '../events/schema.js'
import { isAsyncQuestionId, type SessionView } from '../events/session-types.js'

export type SessionState = Pick<
  SessionView,
  | 'sessionId'
  | 'activeTurnId'
  | 'pendingQuestionId'
  | 'openApprovalIds'
  | 'state'
  | 'since'
> &
  Partial<Pick<SessionView, 'openNonBlockingApprovalIds'>>

type StateEntry = Extract<
  EventEntry,
  {
    type:
      | 'session.state'
      | 'turn.started'
      | 'turn.completed'
      | 'question'
      | 'question.answered'
      | 'approval.requested'
      | 'approval.resolved'
  }
>

const derivedState = (record: SessionState): 'waiting' | 'working' =>
  record.pendingQuestionId !== null || record.openApprovalIds.length > 0
    ? 'waiting'
    : 'working'

/** An entry `endsOpenApprovals` accepts. */
export type ApprovalEndingEntry =
  | Extract<LogEntry, { type: 'turn.started' | 'turn.completed' }>
  | (Extract<LogEntry, { type: 'session.state' }> & {
      state: 'idle' | 'failed'
    })

export const isApprovalEndingEntry = (
  entry: LogEntry
): entry is ApprovalEndingEntry =>
  entry.type === 'turn.started' ||
  entry.type === 'turn.completed' ||
  (entry.type === 'session.state' &&
    (entry.state === 'idle' || entry.state === 'failed'))

/** A tagged completion for an older turn cannot end the current turn.
 * Untagged completions keep the existing terminal record behavior because
 * no turn identity can be inferred from them.
 */
export const isStaleCompletion = (
  record: SessionState,
  entry: LogEntry
): boolean =>
  entry.type === 'turn.completed' &&
  entry.turnId !== undefined &&
  record.activeTurnId !== null &&
  entry.turnId !== record.activeTurnId

/**
 * Whether an entry ends a session's open approvals: an entry of the kind
 * `isApprovalEndingEntry` names, unless it is a stale completion. A tagged
 * completion for an older turn cannot end the active turn's approvals. Not a
 * type guard on purpose: a false answer says nothing about the entry's kind.
 * The record drops them here, and the manager writes each one's closing
 * `approval.resolved` before such an entry, so the log and record agree.
 */
export const endsOpenApprovals = (
  record: SessionState,
  entry: LogEntry
): boolean => isApprovalEndingEntry(entry) && !isStaleCompletion(record, entry)

export const applySessionState = (
  current: SessionState,
  entry: StateEntry
): SessionState => {
  if (isStaleCompletion(current, entry)) return current
  const record = endsOpenApprovals(current, entry)
    ? { ...current, openApprovalIds: [] }
    : current
  switch (entry.type) {
    // A question opened outside a turn can remain after the turn finishes.
    case 'session.state':
      if (entry.state === 'failed')
        return {
          ...record,
          activeTurnId: null,
          pendingQuestionId: null,
          state: 'failed',
          since: entry.since
        }
      if (entry.state === 'idle')
        return isAsyncQuestionId(record.pendingQuestionId)
          ? {
              ...record,
              activeTurnId: null,
              state: 'waiting',
              since: entry.since
            }
          : {
              ...record,
              activeTurnId: null,
              pendingQuestionId: null,
              state: 'idle',
              since: entry.since
            }
      return { ...record, state: derivedState(record), since: entry.since }
    case 'turn.started':
      return {
        ...record,
        activeTurnId: entry.turnId ?? record.activeTurnId,
        pendingQuestionId: null,
        state: 'working',
        since: entry.at
      }
    case 'turn.completed':
      if (
        entry.outcome === 'completed' &&
        isAsyncQuestionId(record.pendingQuestionId)
      )
        return {
          ...record,
          activeTurnId: null,
          state: 'waiting',
          since: entry.at
        }
      return {
        ...record,
        activeTurnId: null,
        pendingQuestionId: null,
        state: entry.outcome === 'failed' ? 'failed' : 'idle',
        since: entry.at
      }
    case 'question':
      return {
        ...record,
        pendingQuestionId: entry.questionId,
        state: 'waiting',
        since: entry.at
      }
    case 'question.answered':
      return {
        ...record,
        pendingQuestionId: null,
        state:
          record.activeTurnId === null && record.openApprovalIds.length === 0
            ? 'idle'
            : derivedState({ ...record, pendingQuestionId: null }),
        since: entry.at
      }
    case 'approval.requested': {
      // The harness carries on without this answer: no waiting.
      if (entry.blocking === false) {
        const open = record.openNonBlockingApprovalIds ?? []
        return open.includes(entry.approvalId)
          ? record
          : {
              ...record,
              openNonBlockingApprovalIds: [...open, entry.approvalId]
            }
      }
      const openApprovalIds = record.openApprovalIds.includes(entry.approvalId)
        ? record.openApprovalIds
        : [...record.openApprovalIds, entry.approvalId]
      return {
        ...record,
        openApprovalIds,
        state: 'waiting',
        since: entry.at
      }
    }
    case 'approval.resolved': {
      const nonBlocking = record.openNonBlockingApprovalIds ?? []
      if (nonBlocking.includes(entry.approvalId))
        return {
          ...record,
          openNonBlockingApprovalIds: nonBlocking.filter(
            id => id !== entry.approvalId
          )
        }
      if (!record.openApprovalIds.includes(entry.approvalId)) return record
      const openApprovalIds = record.openApprovalIds.filter(
        id => id !== entry.approvalId
      )
      return {
        ...record,
        openApprovalIds,
        state: derivedState({ ...record, openApprovalIds }),
        since: entry.at
      }
    }
  }
}
