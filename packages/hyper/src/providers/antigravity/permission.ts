import { z } from 'zod'
import type { AntigravityFrame } from './connection.js'

const method = 'session/request_permission'

const optionKindSchema = z.enum([
  'allow_once',
  'reject_once',
  'allow_always',
  'reject_always'
])

const fallbackOptionSchema = z
  .object({
    kind: optionKindSchema.nullish().catch(null),
    optionId: z.string().nullish().catch(null)
  })
  .catch({ kind: null, optionId: null })

export type PermissionReply =
  | { outcome: { outcome: 'cancelled' } }
  | { outcome: { outcome: 'selected'; optionId: string } }

// A cancelled permission outcome is only a denial. Stopping requires session/cancel.
const cancelled: PermissionReply = { outcome: { outcome: 'cancelled' } }

const selected = (optionId: string): PermissionReply => ({
  outcome: { outcome: 'selected', optionId }
})

/**
 * The reply that denies a request nobody answered: its `reject_once` option
 * by the vendor's own id, or `cancelled` when it offers no usable one. It
 * is the reply for a malformed request too, and never selects an approval.
 */
const failClosed = (frame: AntigravityFrame): PermissionReply => {
  const parsed = z
    .object({
      method: z.literal(method),
      params: z.object({ options: z.array(fallbackOptionSchema) })
    })
    .safeParse(frame)
  const deny = parsed.success
    ? parsed.data.params.options.find(
        option =>
          option.kind === 'reject_once' && (option.optionId ?? '').length > 0
      )
    : undefined
  return deny?.optionId === null || deny?.optionId === undefined
    ? cancelled
    : selected(deny.optionId)
}

export const Permission = { method, reply: { failClosed } }
