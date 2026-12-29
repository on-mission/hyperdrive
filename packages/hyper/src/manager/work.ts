import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import { jsonValueSchema } from '../events/json.js'
import { heldWorkSchema } from '../events/schema.js'

/**
 * One item `listWork` returns. `from: 'harness'`: the running harness listed
 * it just now. `from: 'record'`: the harness can't be asked for this kind,
 * or its agent isn't running, so it is the item as the harness last
 * reported it in the session's record (`work.changed`, not yet
 * `work.ended`).
 */
export const listedWorkSchema = z.object({
  work: heldWorkSchema,
  from: z.enum(['harness', 'record'])
})
/**
 * One item `listWork()` returns, and whether the harness listed it now or it
 * comes from the session's record.
 *
 * @useDeclaredType
 */
export type ListedWork = z.infer<typeof listedWorkSchema>

export const listWorkResultSchema = z.object({
  work: z.array(listedWorkSchema)
})
/**
 * What `listWork()` returns.
 *
 * @useDeclaredType
 */
export type ListWorkResult = z.infer<typeof listWorkResultSchema>

/** A task's output, as the harness gives it. */
export const workOutputSchema = z.object({
  output: z.string(),
  totalBytes: z.number().int().nonnegative().exactOptional(),
  truncated: z.boolean().exactOptional()
})
/**
 * A task's output, as the harness gives it.
 *
 * @useDeclaredType
 */
export type WorkOutputResult = z.infer<typeof workOutputSchema>

/** What a work control returns: the harness's own reply, unchanged. */
export const workReplySchema = z.object({ raw: jsonValueSchema })
/**
 * The harness's own reply, unchanged.
 *
 * @useDeclaredType
 */
export type WorkReply = z.infer<typeof workReplySchema>

export const workIdInputSchema = z.object({
  sessionId: identifierSchema,
  workId: z.string().min(1)
})
export const reorderWorkInputSchema = z.object({
  sessionId: identifierSchema,
  workIds: z.array(z.string().min(1))
})
export const editWorkInputSchema = workIdInputSchema.extend({
  text: z.string()
})
