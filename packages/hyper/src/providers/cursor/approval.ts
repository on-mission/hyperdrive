import type { ApprovalChoice } from '../../events/schema.js'
import type { ApprovalAnswer } from '../contract.js'
import { declinedText } from '../declined-text.js'

/** The worker's callback name for the SDK's `onToolApproval`. */
export const toolApprovalCallback = 'cursor-tool-approval'

/**
 * The SDK's `ToolApprovalDecision`: the handler's two answers. A rejection's
 * `reason` is required, and the SDK gives it to the model.
 */
type ToolApprovalDecision =
  | { kind: 'approved' }
  | { kind: 'rejected'; reason: string }

/** The SDK's two decisions as choices. They are the same for every request. */
export const toolApprovalChoices = [
  { id: 'approve', origin: 'protocol', effect: 'approve', scope: 'once' },
  {
    id: 'reject',
    origin: 'protocol',
    effect: 'decline',
    scope: 'once',
    takesNote: true
  }
] satisfies ApprovalChoice[]

/**
 * The SDK decision for a chosen choice, or null when the id is neither of
 * the two. A note is the rejection's `reason`, unchanged.
 */
export const toolApprovalDecision = (
  answer: Exclude<ApprovalAnswer, { response: unknown }>
): ToolApprovalDecision | null => {
  const choiceId = typeof answer === 'string' ? answer : answer.choiceId
  if (choiceId === 'approve') return { kind: 'approved' }
  if (choiceId === 'reject')
    return {
      kind: 'rejected',
      reason:
        typeof answer === 'string'
          ? declinedText
          : (answer.note ?? declinedText)
    }
  return null
}
