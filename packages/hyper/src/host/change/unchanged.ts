import { conversationChangedSince } from '../../conversation/history.js'
import type { SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import type { SessionHistory } from '../files/session-history.js'
import type { ConversationExpectation } from '../session-store.js'

/** Check that the conversation still matches its expected boundary. */
export const unchangedSince = ({
  history,
  sessionId,
  incarnation,
  expected
}: {
  history: Pick<
    SessionHistory,
    'sequenceHead' | 'snapshot' | 'boundedForkHistory' | 'epoch' | 'read'
  >
  sessionId: SessionId
  incarnation: Incarnation
  expected: ConversationExpectation
}) => {
  if (expected.bounded === true) {
    const head = history.sequenceHead(sessionId)
    if (
      incarnation !== expected.incarnation ||
      head.tail.incarnation !== incarnation ||
      expected.epoch !== head.epoch ||
      head.tail.entry < expected.historyRevision
    )
      return false
    if (head.tail.entry === expected.historyRevision) return true
    if (head.tail.entry - expected.historyRevision > 64) return false
    const view = history.snapshot(sessionId)
    const entries = history.boundedForkHistory(view, expected.historyRevision)
    return (
      entries !== undefined &&
      !conversationChangedSince(
        { historyRevision: view.historyRevision, entries },
        expected.historyRevision
      )
    )
  }
  return (
    incarnation === expected.incarnation &&
    (expected.epoch === undefined ||
      history.epoch(sessionId) === expected.epoch) &&
    !conversationChangedSince(
      history.read({
        sessionId,
        raw: false,
        after: { entry: expected.historyRevision, eventIndex: null }
      }),
      expected.historyRevision
    )
  )
}
