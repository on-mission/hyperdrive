import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import type { ApprovalChoice, ApprovalSubject } from '../../events/schema.js'
import { AntigravityToolCall } from './tool-call.js'
import { AntigravityToolName, type SelectedHostTools } from './tool-name.js'

/**
 * agy's permission requests turned into Hyper's approval choices. Every option
 * agy offers is passed on, with what it does when agy says; nothing is chosen
 * for the user, and an option whose kind is unknown is shown unavailable
 * rather than given an effect we do not know. Pure.
 */

const optionSchema = z.object({
  optionId: z.string().min(1),
  kind: z.string().nullish().catch(null),
  name: z.string().nullish().catch(null)
})

const toolCallSchema = z.object({
  toolCallId: z.string().min(1).nullish().catch(null),
  kind: z.string().nullish().catch(null),
  title: z.string().nullish().catch(null),
  name: z.string().nullish().catch(null),
  rawInput: jsonValueSchema.optional(),
  args: jsonValueSchema.optional(),
  locations: z
    .array(z.object({ path: z.string().min(1) }))
    .optional()
    .catch(undefined),
  content: z.array(jsonValueSchema).optional().catch(undefined)
})

const requestSchema = z.object({
  toolCall: toolCallSchema.nullish().catch(null),
  options: z.array(optionSchema).catch([])
})

type ToolCall = z.infer<typeof toolCallSchema>

/** One offered option: the choice Hyper shows, and agy's own option id to answer with. */
export type Offered = { choice: ApprovalChoice; optionId: string }

/** What an opened request shows: its subject, its choices, and the tool call it is about. */
export type Asked = {
  subject: ApprovalSubject
  offered: Offered[]
  toolCallId: string | null
}

/** The approval subject agy's request names, or a labelled `other` when it names none. */
const subjectOf = (
  toolCall: ToolCall | null,
  host: SelectedHostTools | undefined
): ApprovalSubject => {
  if (toolCall === null)
    return { kind: 'other', title: 'Antigravity permission request' }
  const hostTool =
    host === undefined || toolCall.name == null
      ? null
      : AntigravityToolName.hostTool(toolCall.name, host)
  if (hostTool !== null && host !== undefined)
    return { kind: 'mcp-tool', tool: hostTool, server: host.server }
  const tool = { ...toolCall, kind: toolCall.kind ?? undefined }
  if (tool.kind === 'execute') {
    const { raw, echo } = AntigravityToolCall.command(tool)
    const command = raw ?? echo
    if (typeof command === 'string' && command.length > 0)
      return { kind: 'command', command }
  }
  if (tool.kind === 'edit') {
    const paths = [
      ...AntigravityToolCall.writeTargets(tool),
      ...AntigravityToolCall.locations(tool)
    ].filter(
      (path): path is string => typeof path === 'string' && path.length > 0
    )
    const [first, ...rest] = paths
    if (first !== undefined)
      return { kind: 'file-change', paths: [first, ...rest] }
  }
  return {
    kind: 'other',
    title:
      toolCall.title ??
      toolCall.name ??
      toolCall.kind ??
      'Antigravity permission request'
  }
}

/**
 * The effect and scope of an option kind agy names. A kind Hyper does not
 * know is an approval, scope `vendor`, with agy's own option as `remembers`:
 * it is never shown as a safe "no".
 */
const shapeOf = (option: {
  optionId: string
  kind: string | null
  name: string | null
}): Record<string, unknown> => {
  switch (option.kind) {
    case 'allow_once':
      return { effect: 'approve', scope: 'once' }
    case 'reject_once':
      return { effect: 'decline', scope: 'once' }
    case 'allow_always':
      return { effect: 'approve', scope: 'saved', remembers: 'allow_always' }
    case 'reject_always':
      return { effect: 'decline', scope: 'saved', remembers: 'reject_always' }
    default:
      return {
        effect: 'approve',
        scope: 'vendor',
        remembers: JSON.stringify(option)
      }
  }
}

/** agy's `session/request_permission`: its subject, and one choice per option it offers. */
export const approvalRequest = (
  params: JsonValue | undefined,
  host?: SelectedHostTools
): Asked => {
  const parsed = requestSchema.safeParse(params ?? {})
  const body = parsed.success ? parsed.data : { toolCall: null, options: [] }
  const offered: Offered[] = body.options.map((option, index) => ({
    optionId: option.optionId,
    choice: {
      id: `option-${index + 1}`,
      origin: 'request',
      ...shapeOf({
        optionId: option.optionId,
        kind: option.kind ?? null,
        name: option.name ?? null
      })
    } as ApprovalChoice
  }))
  return {
    subject: subjectOf(body.toolCall ?? null, host),
    offered,
    toolCallId: body.toolCall?.toolCallId ?? null
  }
}

/**
 * Any other request agy sends. Nothing about it is known, so it has no
 * choices: the consumer answers it with its own JSON.
 */
export const unknownRequest = (method: string): Asked => ({
  subject: { kind: 'other', title: method },
  offered: [],
  toolCallId: null
})
