import { z } from 'zod'
import type { JsonValue } from '../../events/values.js'

const candidateSchema = z.object({
  sessionUpdate: z.literal('tool_call'),
  rawInput: z.object({
    Path: z.string(),
    ArtifactMetadata: z.object({
      RequestFeedback: z.literal(true),
      UserFacing: z.literal(true)
    })
  })
})
const completedSchema = z.object({
  sessionUpdate: z.literal('tool_call_update'),
  status: z.literal('completed'),
  content: z.array(z.unknown()).optional()
})
const diffSchema = z.object({
  type: z.literal('diff'),
  path: z.string(),
  newText: z.string().optional()
})

/** agy's feedback-marked artifact in this session, not an ordinary file. */
export const planArtifactCandidate = (
  update: JsonValue,
  vendorSessionId: string | null,
  mode: string | null
): string | undefined => {
  if (mode !== 'plan' || vendorSessionId === null) return undefined
  const parsed = candidateSchema.safeParse(update)
  if (!parsed.success) return undefined
  const path = parsed.data.rawInput.Path
  const parts = path.split(/[\\/]+/)
  const index = parts.lastIndexOf('brain')
  return index >= 2 &&
    parts[index - 2] === '.gemini' &&
    parts[index - 1] === 'antigravity-cli' &&
    parts[index + 1] === vendorSessionId &&
    index + 2 < parts.length
    ? path
    : undefined
}

/** Only the complete replacement text for the already identified path. */
export const planArtifactText = (
  update: JsonValue,
  path: string
): string | undefined => {
  const parsed = completedSchema.safeParse(update)
  if (!parsed.success) return undefined
  for (const item of parsed.data.content ?? []) {
    const diff = diffSchema.safeParse(item)
    if (
      diff.success &&
      diff.data.path === path &&
      diff.data.newText !== undefined
    )
      return diff.data.newText
  }
  return undefined
}
