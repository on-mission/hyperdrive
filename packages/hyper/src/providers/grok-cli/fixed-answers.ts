import type { JsonObject } from '../../events/json.js'
import type { ApprovalChoice } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'

/**
 * Grok's two requests whose answers are a fixed set, not the options the
 * request lists: plan exit and an MCP server's form. Their reply shapes were
 * measured on Grok 1.0.116 (plans/grok-live-list/README.md): a reply in any
 * other shape is read as another answer, so each choice here names the one
 * shape Grok reads for it.
 */
export type FixedAnswer = 'plan' | 'elicit'

/**
 * The form and URL modes of an MCP request are measured (same three replies).
 * Any other mode keeps the options the request gives, as before.
 */
export const fixedAnswerFor = (
  method: string,
  params: Record<string, unknown>
): FixedAnswer | null => {
  if (method === '_x.ai/exit_plan_mode') return 'plan'
  if (
    method === '_x.ai/mcp/elicit' &&
    (params['mode'] === 'form' || params['mode'] === 'url')
  )
    return 'elicit'
  return null
}

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The choices a fixed-answer request offers. Plan exit: approve; request
 * changes, with a note for the model; abandon the plan. An MCP request, form
 * or URL: accept, which takes the form's values when it has fields (a URL
 * request has none); decline; cancel.
 */
export const fixedChoices = (
  kind: FixedAnswer,
  params: Record<string, unknown>
): ApprovalChoice[] => {
  if (kind === 'plan')
    return [
      { id: 'approve', origin: 'protocol', effect: 'approve', scope: 'once' },
      {
        id: 'changes',
        origin: 'protocol',
        effect: 'decline',
        scope: 'once',
        takesNote: true
      },
      { id: 'abandon', origin: 'protocol', effect: 'cancel', scope: 'once' }
    ]
  const schema = params['requestedSchema']
  const fields = isObject(schema) ? schema['properties'] : undefined
  const hasFields = isObject(fields) && Object.keys(fields).length > 0
  return [
    {
      id: 'accept',
      origin: 'protocol',
      effect: 'approve',
      scope: 'once',
      ...(isObject(schema) && hasFields ? { contentSchema: schema } : {})
    },
    { id: 'decline', origin: 'protocol', effect: 'decline', scope: 'once' },
    { id: 'cancel', origin: 'protocol', effect: 'cancel', scope: 'once' }
  ]
}

/**
 * The reply Grok reads for a choice, or a refusal when the answer cannot be
 * sent: a choice that is not one of these, or changes with no note.
 */
export const fixedReply = (
  kind: FixedAnswer,
  answer: {
    readonly choiceId: string
    readonly note?: string
    readonly content?: JsonObject
  }
): { result: JsonValue } | { refusal: string } => {
  if (kind === 'plan') {
    if (answer.choiceId === 'approve')
      return { result: { outcome: 'approved' } }
    if (answer.choiceId === 'abandon')
      return { result: { outcome: 'abandoned' } }
    if (answer.choiceId === 'changes')
      return answer.note === undefined || answer.note.length === 0
        ? { refusal: 'Requesting changes to a plan needs a note.' }
        : { result: { outcome: 'changes', feedback: answer.note } }
    return { refusal: 'Grok needs one of the offered choices.' }
  }
  if (answer.choiceId === 'accept')
    return {
      result: {
        outcome: 'accept',
        ...(answer.content === undefined ? {} : { content: answer.content })
      }
    }
  if (answer.choiceId === 'decline') return { result: { outcome: 'decline' } }
  if (answer.choiceId === 'cancel') return { result: { outcome: 'cancel' } }
  return { refusal: 'Grok needs one of the offered choices.' }
}
