import { z } from 'zod'
import { jsonObjectSchema } from '../../events/json.js'
import { type AccountLimitWindow, instantSchema } from '../../events/schema.js'
import type { LimitsEvidence } from '../index.js'
import { CursorFailure } from './failure.js'

const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('signed-out') }),
  z.object({
    kind: z.literal('read'),
    me: jsonObjectSchema,
    currentPeriodUsage: jsonObjectSchema
  })
])

const nonnegative = z.number().finite().nonnegative()
const displayMessage = z.string().nullish()
const membership = z.object({ membershipType: z.string().min(1).nullish() })
const cycleInstant = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(instantSchema)
  .nullish()
const periodUsage = z.object({
  // Only used for the length, so an unreadable start leaves it null.
  billingCycleStart: cycleInstant.catch(null),
  billingCycleEnd: cycleInstant,
  displayMessage,
  namedModelSelectedDisplayMessage: displayMessage,
  planUsage: z
    .object({
      totalPercentUsed: nonnegative.nullish(),
      apiPercentUsed: nonnegative.nullish(),
      autoPercentUsed: nonnegative.nullish()
    })
    .nullish(),
  spendLimitUsage: z
    .object({
      individualLimit: nonnegative.nullish(),
      individualUsed: nonnegative.nullish()
    })
    .nullish()
})

export const cursorLimitsFrom = (
  value: unknown,
  fetchedAt: number
): LimitsEvidence => {
  // Map Cursor's dashboard replies to plan windows and retain the original readings.
  const unreadable = () =>
    CursorFailure.thrown('provider-unavailable', value, {
      message: 'Cursor sent plan limits Hyper cannot read.'
    })
  const result = replySchema.safeParse(value)
  if (!result.success) throw unreadable()
  const reply = result.data
  if (reply.kind === 'signed-out') return reply

  const { me, currentPeriodUsage } = reply
  const plan = membership.safeParse(me)
  const period = periodUsage.safeParse(currentPeriodUsage)
  if (!plan.success || !period.success) throw unreadable()
  const usage = period.data
  const start = usage.billingCycleStart
  const end = usage.billingCycleEnd
  // The cycle's length as Cursor reports it, not an assumed month.
  const cycleMinutes =
    start != null && end != null && end > start
      ? Math.round((end - start) / 60_000)
      : null
  const window = (
    name: string,
    percent: number | null | undefined,
    label: string | null | undefined
  ): AccountLimitWindow => ({
    name,
    usedPercent: percent ?? null,
    label: label ? { text: label } : null,
    model: null,
    resetsAt: end ?? null,
    windowMinutes: cycleMinutes,
    status: null,
    fetchedAt
  })

  const spend = usage.spendLimitUsage
  const spendPercent =
    spend?.individualUsed != null &&
    spend.individualLimit != null &&
    spend.individualLimit > 0
      ? (spend.individualUsed / spend.individualLimit) * 100
      : null

  return {
    kind: 'read',
    limits: {
      plan: plan.data.membershipType ?? null,
      windows: [
        window(
          'included-total',
          usage.planUsage?.totalPercentUsed,
          usage.displayMessage
        ),
        window(
          'included-api',
          usage.planUsage?.apiPercentUsed,
          usage.namedModelSelectedDisplayMessage
        ),
        // Cursor's auto model message can describe total usage. It remains in raw.
        window('included-auto', usage.planUsage?.autoPercentUsed, null),
        window('user-spend-limit', spendPercent, null)
      ],
      credits: null,
      raw: { me, currentPeriodUsage }
    }
  }
}
