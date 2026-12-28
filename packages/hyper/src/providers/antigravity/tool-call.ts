import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'

type ToolCall = {
  rawInput?: JsonValue | undefined
  args?: JsonValue | undefined
  locations?: readonly { path: string }[] | undefined
  content?: JsonValue | undefined
}

const inputSchema = z.record(z.string(), jsonValueSchema)
const input = (value: unknown): z.infer<typeof inputSchema> | null => {
  const parsed = inputSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** The vendor fields that identify a diff and its write target. */
const diffBlock = z.object({
  type: z.literal('diff'),
  path: jsonValueSchema.optional()
})

/** Vendor fields only; callers decide which values are safe to display. */
export const AntigravityToolCall = {
  diffBlock,
  command: (
    call: ToolCall
  ): { raw: JsonValue | undefined; echo: JsonValue | undefined } => ({
    raw: input(call.rawInput)?.['CommandLine'],
    echo: input(call.args)?.['CommandLine']
  }),
  writeTargets: (call: ToolCall): (JsonValue | undefined)[] => [
    ...[call.rawInput, call.args].flatMap(value => {
      const fields = input(value)
      return fields !== null && Object.hasOwn(fields, 'Path')
        ? [fields['Path']]
        : []
    }),
    ...(Array.isArray(call.content) ? call.content : []).flatMap(block => {
      const diff = diffBlock.safeParse(block)
      return diff.success ? [diff.data.path] : []
    })
  ],
  locations: (call: ToolCall): string[] =>
    call.locations?.map(location => location.path) ?? []
}
