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
  history: SessionHistory
  sessionId: SessionId
  incarnation: Incarnation
  expected: ConversationExpectation
}) =>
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
