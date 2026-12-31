import type { ElicitationResult } from '@anthropic-ai/claude-agent-sdk'
import type { JsonObject } from '../../events/json.js'
import type { ApprovalChoice } from '../../events/schema.js'

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The answers an MCP server's request for input takes: the three actions of
 * the protocol. Accepting a form that has fields takes their values.
 */
export const elicitationChoices = (
  request: Record<string, unknown>
): ApprovalChoice[] => {
  const schema = request['requestedSchema']
  const fields = isObject(schema) ? schema['properties'] : undefined
  return [
    {
      id: 'accept',
      origin: 'protocol',
      effect: 'approve',
      scope: 'once',
      ...(isObject(schema) && isObject(fields) && Object.keys(fields).length > 0
        ? { contentSchema: schema }
        : {})
    },
    { id: 'decline', origin: 'protocol', effect: 'decline', scope: 'once' },
    { id: 'cancel', origin: 'protocol', effect: 'cancel', scope: 'once' }
  ]
}

/** The reply for a choice, or null when it is none of them. */
export const answerElicitation = (answer: {
  readonly choiceId?: string
  readonly content?: JsonObject
}): { action: ElicitationResult['action']; content?: JsonObject } | null => {
  const { choiceId, content } = answer
  if (choiceId !== 'accept' && choiceId !== 'decline' && choiceId !== 'cancel')
    return null
  return { action: choiceId, ...(content === undefined ? {} : { content }) }
}
