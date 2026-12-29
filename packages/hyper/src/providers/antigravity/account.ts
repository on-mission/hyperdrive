import { tryit } from 'radash'
import { z } from 'zod'
import { jsonValueSchema, parseJsonText } from '../../events/json.js'
import type { AccountLimits } from '../../events/schema.js'
import type { SessionNew } from './session-new.js'

// A malformed value stays unknown on its own; it never changes another
// bucket's reported limits. A missing ID cannot identify a window.
const usageBucketSchema = z
  .object({
    id: z.string().min(1),
    window: z.string().optional().catch(undefined),
    remaining_fraction: z
      .number()
      .finite()
      .min(0)
      .max(1)
      .optional()
      .catch(undefined),
    reset_time: z.string().optional().catch(undefined)
  })
  .nullable()
  .catch(null)

const usageGroupSchema = z
  .object({
    name: z.string().min(1).nullish().catch(null),
    buckets: z.array(usageBucketSchema).nullish().catch(null)
  })
  .catch({ name: null, buckets: null })

const usageOutputSchema = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({
    name: z.literal('usage'),
    data: z.object({ groups: z.array(usageGroupSchema) })
  })
})

const windowMinutes: Readonly<Record<string, number>> = {
  '5h': 5 * 60,
  weekly: 7 * 24 * 60
}

const resetTime = (value: string | undefined): number | null => {
  if (value === undefined) return null
  const parts =
    /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|([+-])(\d\d):(\d\d))$/u.exec(
      value
    )
  if (parts === null) return null
  const [, year, month, day, hour, minute, second, , zoneHour, zoneMinute] =
    parts
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59 ||
    Number(zoneHour ?? 0) > 23 ||
    Number(zoneMinute ?? 0) > 59
  )
    return null
  const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`)
  if (
    !Number.isFinite(calendar.getTime()) ||
    calendar.getUTCFullYear() !== Number(year) ||
    calendar.getUTCMonth() + 1 !== Number(month) ||
    calendar.getUTCDate() !== Number(day)
  )
    return null
  const time = Date.parse(value)
  // agy uses the Unix epoch when an untouched window has no active reset.
  return Number.isFinite(time) && time > 0 ? time : null
}

/** The vendor tier name from a `session/new` result, or null when unreported. */
export const planFrom = (session: SessionNew): string | null =>
  session._meta?.antigravity?.tier?.name ?? null

/**
 * `agy usage --json` stdout as account limits, or null when it is not a
 * successful report: no report means no guessed limits.
 */
export const limitsFrom = (
  stdout: string,
  plan: string | null,
  fetchedAt: number
): AccountLimits | null => {
  const [parseError, text] = tryit(() => parseJsonText(stdout))()
  if (parseError !== undefined) return null
  const usage = usageOutputSchema.safeParse(text)
  if (!usage.success) return null
  const windows = usage.data.command.data.groups.flatMap(group =>
    (group.buckets ?? []).flatMap(bucket => {
      if (bucket === null) return []
      return [
        {
          name: bucket.id,
          // agy names the models a group's windows count, not each window.
          label: group.name ? { text: group.name } : null,
          model: null,
          usedPercent:
            bucket.remaining_fraction === undefined
              ? null
              : (1 - bucket.remaining_fraction) * 100,
          resetsAt: resetTime(bucket.reset_time),
          windowMinutes:
            bucket.window !== undefined &&
            Object.hasOwn(windowMinutes, bucket.window)
              ? (windowMinutes[bucket.window] ?? null)
              : null,
          status: null,
          fetchedAt
        }
      ]
    })
  )
  return { plan, windows, credits: null, raw: jsonValueSchema.parse(text) }
}
