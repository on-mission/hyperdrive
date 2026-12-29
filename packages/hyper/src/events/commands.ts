import { z } from 'zod'
import type { JsonValue } from './json.js'
import { jsonValueSchema } from './json.js'

/**
 * One slash command or skill a harness lists. A field is absent when the
 * harness did not give it; the harness's own row is in the list's `raw`.
 */
export const commandEntrySchema = z.object({
  /** As the harness lists it, with no leading slash. */
  name: z.string(),
  description: z.string().optional(),
  /** What to type after it, when the harness says. */
  argumentHint: z.string().optional(),
  /** Where it comes from, when the harness says so in a word the provider knows. */
  source: z.enum(['built-in', 'user', 'project', 'plugin', 'admin']).optional(),
  /** The plugin's name or id, when the harness names it. */
  plugin: z.string().optional(),
  /** The file that defines it, when the harness gives one. */
  path: z.string().optional(),
  /** Listed, but the harness will not run it. */
  disabled: z.literal(true).optional(),
  /**
   * The text that runs it in an ordinary message: `/review`, `$review`.
   * Absent: the harness gives no way to run this entry from message text.
   */
  invoke: z.string().optional()
})

/**
 * One command or skill the harness lists.
 *
 * @useDeclaredType
 */
export type CommandEntry = z.infer<typeof commandEntrySchema>

/**
 * A harness's commands and skills, one entry per harness row, in the
 * harness's order, with none left out. `raw` is the harness's original
 * answer or frame, unchanged.
 */
export const commandListSchema = z.object({
  commands: z.array(commandEntrySchema),
  raw: jsonValueSchema
})

/** The harness's commands and skills. `raw` is its original answer. */
export type CommandList = { commands: CommandEntry[]; raw: JsonValue }

/** A session's list, or a folder's list with no session. */
export const listCommandsInputSchema = z.union([
  z.object({ sessionId: z.string().min(1) }).strict(),
  z
    .object({ providerId: z.string().min(1), folder: z.string().min(1) })
    .strict()
])

/** What `listCommands()` takes: a session, or a provider and a folder. */
export type ListCommandsInput = (
  | { sessionId: string; providerId?: never; folder?: never }
  | { providerId: string; folder: string; sessionId?: never }
) & { signal?: AbortSignal }
