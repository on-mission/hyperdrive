import { z } from 'zod'

/** What `setHostTools()` takes. */
export type SetHostToolsInput = {
  sessionId: string
  /** IDs of the tools to make available in this session. */
  hostTools: readonly string[]
  /** When `'skip'`, returns `{ changed: false, skippedBusy: true }` instead of throwing if the session is not idle. Defaults to `'fail'`. */
  ifBusy?: 'fail' | 'skip'
}

export const setHostToolsResultSchema = z.discriminatedUnion('changed', [
  z.object({
    changed: z.literal(true),
    applies: z.enum(['now', 'next-message'])
  }),
  z.object({ changed: z.literal(false), skippedBusy: z.boolean().optional() })
])

/**
 * Whether the tools changed, and when the change applies.
 *
 * @useDeclaredType
 */
export type SetHostToolsResult = z.infer<typeof setHostToolsResultSchema>
