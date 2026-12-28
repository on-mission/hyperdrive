import type {
  SDKControlGetUsageResponse,
  SDKRateLimitInfo
} from '@anthropic-ai/claude-agent-sdk'
import { replace } from 'radash'
import { z } from 'zod'
import { jsonValueSchema } from '../../events/json.js'
import type { NamedModel } from '../../events/model-name.js'
import type { AccountLimits, AccountLimitWindow } from '../../events/schema.js'
import { ClaudeFailure, type LimitEvidence } from './failure.js'
import { ClaudeModelId } from './model-id.js'

// A field the frame omits or sends malformed is null.
const vendorNumber = z
  .number()
  .finite()
  .nullish()
  .catch(null)
  .transform(value => value ?? null)

const vendorText = z
  .string()
  .nullish()
  .catch(null)
  .transform(value => value ?? null)

// A window that is not an object is kept as an all-null row and marked
// `malformed`, so the loss is named rather than read as an empty window.
const rateWindowSchema = z
  .object({
    utilization: vendorNumber,
    resetsAt: vendorNumber,
    status: vendorText
  })
  .transform(fields => ({ ...fields, malformed: false }))
  .catch({ utilization: null, resetsAt: null, status: null, malformed: true })

type RateWindow = z.infer<typeof rateWindowSchema>

const unifiedWindowsSchema = z.object({
  unifiedWindows: z.record(z.string(), rateWindowSchema)
})

const rateLimitSchema = z.object({
  status: vendorText,
  resetsAt: vendorNumber,
  rateLimitType: vendorText,
  utilization: vendorNumber
})

const overageFieldsSchema = z.object({
  overageStatus: vendorText,
  overageResetsAt: vendorNumber,
  overageDisabledReason: vendorText
})

// Presence is the raw key. A lone overage flag (`isUsingOverage`,
// `overageInUse`, `overageEnabled`) does not name an overage window.
const overageKeys = [
  'overageStatus',
  'overageResetsAt',
  'overageDisabledReason'
] as const satisfies readonly (keyof SDKRateLimitInfo)[]

type RateLimitFrame = Readonly<Record<string, unknown>>

// Every window key the SDK names, so a key a newer SDK adds fails the build
// until its length is decided here. `overage` has no fixed length.
const windowMinutes = {
  five_hour: 300,
  seven_day: 10080,
  seven_day_opus: 10080,
  seven_day_sonnet: 10080,
  seven_day_overage_included: 10080,
  overage: null
} as const satisfies Record<
  NonNullable<SDKRateLimitInfo['rateLimitType']>,
  number | null
>

// The vendor's name is any string: looked up as an own key, so a name
// outside the SDK's union (or an inherited one) is null.
const minutesByName: Readonly<Record<string, number | null>> = windowMinutes

const minutesFor = (name: string): number | null =>
  Object.hasOwn(minutesByName, name) ? (minutesByName[name] ?? null) : null

const rateLimitFrameSchema = z.record(z.string(), z.unknown())

const overageNamed = (info: RateLimitFrame): boolean =>
  overageKeys.some(key => Object.hasOwn(info, key))

const textOrNull = (value: string | null): string | null => {
  if (value === null || value.length === 0) return null
  return value
}

const usedPercentOf = (utilization: number | null): number | null => {
  if (utilization === null) return null
  const percent = utilization * 100
  if (!Number.isFinite(percent) || percent < 0) return null
  return percent
}

const resetsAtMs = (seconds: number | null): number | null => {
  if (seconds === null) return null
  if (seconds < 0) return null
  const ms = seconds * 1000
  if (!Number.isSafeInteger(ms)) return null
  return ms
}

// Utilization is a fraction. A raw value past this is a unit change, not
// a window more than ten times over its limit.
const utilizationCeiling = 10

// No Claude window resets further out than this; a later reset is a unit
// change (milliseconds sent as seconds), not a real reset time.
const resetHorizonMs = 400 * 24 * 60 * 60 * 1000

/** The windows read from one frame, and what was lost reading them. */
export type ClaudeLimitWindows = {
  windows: AccountLimitWindow[]
  /**
   * One entry per loss: `malformed window <name>`, `unnamed window`,
   * `utilization out of range <name>`, `resetsAt implausible <name>`.
   */
  dropped: string[]
}

const noWindows = (): ClaudeLimitWindows => ({ windows: [], dropped: [] })

/** Losses in one named window's raw fields. The window is still kept. */
const droppedOf = (input: {
  name: string
  utilization: number | null
  resetsAt: number | null
  malformed: boolean
  fetchedAt: number
}): string[] => {
  const name = input.name
  const resetsAt = resetsAtMs(input.resetsAt)
  return [
    ...(input.malformed ? [`malformed window ${name}`] : []),
    ...(input.utilization !== null && input.utilization > utilizationCeiling
      ? [`utilization out of range ${name}`]
      : []),
    ...(resetsAt !== null && resetsAt - input.fetchedAt > resetHorizonMs
      ? [`resetsAt implausible ${name}`]
      : [])
  ]
}

// `Opus 4.8`, `Claude Sonnet 5.5`: Claude's own words for a window over
// one model. A family alone (`Fable`, `seven_day_opus`) or a pool names no
// single model, so it gets none.
const scopedName = /^(?:Claude\s+)?([A-Za-z]+)\s+(\d+)\.(\d+)$/u

/**
 * The model a `model_scoped` window limits, from Claude's `display_name`:
 * the vendor id in Claude's own shape, read back through Claude's model
 * mapping. Absent when the words name no single model.
 */
const windowModel = (displayName?: string): NamedModel | undefined => {
  if (displayName === undefined) return undefined
  const [, family, major, minor] = scopedName.exec(displayName.trim()) ?? []
  if (family === undefined || major === undefined || minor === undefined) {
    return undefined
  }
  const id = `claude-${family.toLowerCase()}-${major}-${minor}`
  const read = ClaudeModelId.parse(id)
  if (read.family === null) return undefined
  return {
    id,
    maker: read.maker,
    family: read.family,
    version: read.version
  }
}

const modelOf = (displayName?: string): NamedModel | null =>
  windowModel(displayName) ?? null

const windowOf = (input: {
  name: string
  utilization: number | null
  resetsAt: number | null
  status: string | null
  fetchedAt: number
}): AccountLimitWindow => ({
  name: input.name,
  label: null,
  model: null,
  usedPercent: usedPercentOf(input.utilization),
  resetsAt: resetsAtMs(input.resetsAt),
  windowMinutes: minutesFor(input.name),
  status: textOrNull(input.status),
  fetchedAt: input.fetchedAt
})

const windowsFromUnified = (
  windows: Readonly<Record<string, RateWindow>>,
  fetchedAt: number
): ClaudeLimitWindows => {
  const entries = Object.entries(windows)
  const named = entries.filter(([name]) => name.length > 0)
  return {
    windows: named.map(([name, fields]) =>
      windowOf({
        name,
        utilization: fields.utilization,
        resetsAt: fields.resetsAt,
        status: fields.status,
        fetchedAt
      })
    ),
    dropped: [
      ...(named.length < entries.length ? ['unnamed window'] : []),
      ...named.flatMap(([name, fields]) =>
        droppedOf({
          name,
          utilization: fields.utilization,
          resetsAt: fields.resetsAt,
          malformed: fields.malformed,
          fetchedAt
        })
      )
    ]
  }
}

// The keys a single-window frame's own window is read from.
const singleWindowKeys = [
  'status',
  'resetsAt',
  'utilization'
] as const satisfies readonly (keyof z.infer<typeof rateLimitSchema>)[]

/**
 * The overage window, when this frame carries `overageStatus`,
 * `overageResetsAt`, or `overageDisabledReason`. A window this frame
 * already named `overage` keeps its `usedPercent`; the overage fields fill
 * only its status and reset time, and only where they are present.
 * Otherwise the overage window is added with a null `usedPercent`, and its
 * status is `overageStatus`, else the disabled reason, so the row says why
 * it exists.
 */
const withOverage = (
  windows: AccountLimitWindow[],
  info: RateLimitFrame,
  fetchedAt: number
): AccountLimitWindow[] => {
  if (!overageNamed(info)) return windows
  const overage = overageFieldsSchema.parse(info)
  const status =
    textOrNull(overage.overageStatus) ??
    textOrNull(overage.overageDisabledReason)
  const resetsAt = resetsAtMs(overage.overageResetsAt)
  const named = windows.find(window => window.name === 'overage')
  if (named === undefined) {
    return [
      ...windows,
      {
        name: 'overage',
        label: null,
        model: null,
        usedPercent: null,
        resetsAt,
        windowMinutes: null,
        status,
        fetchedAt
      }
    ]
  }
  const filled: AccountLimitWindow = {
    ...named,
    status: status ?? named.status,
    resetsAt: resetsAt ?? named.resetsAt
  }
  return replace(windows, filled, window => window === named)
}

const namedWindows = (
  info: RateLimitFrame,
  fetchedAt: number
): ClaudeLimitWindows => {
  if (Object.hasOwn(info, 'unifiedWindows')) {
    const parsed = unifiedWindowsSchema.safeParse(info)
    if (!parsed.success) return noWindows()
    return windowsFromUnified(parsed.data.unifiedWindows, fetchedAt)
  }
  const fields = rateLimitSchema.parse(info)
  const name = textOrNull(fields.rateLimitType)
  if (name === null) {
    // A window's fields with no type to name it: nothing is kept.
    const unnamed = singleWindowKeys.some(key => Object.hasOwn(info, key))
    return { windows: [], dropped: unnamed ? ['unnamed window'] : [] }
  }
  return {
    windows: [
      windowOf({
        name,
        utilization: fields.utilization,
        resetsAt: fields.resetsAt,
        status: fields.status,
        fetchedAt
      })
    ],
    dropped: droppedOf({
      name,
      utilization: fields.utilization,
      resetsAt: fields.resetsAt,
      malformed: false,
      fetchedAt
    })
  }
}

/**
 * Windows from one `rate_limit_info`. `unifiedWindows` is read from the
 * frame even though the SDK type does not list it. `overageStatus`,
 * `overageResetsAt`, or `overageDisabledReason` fills or adds the window
 * named `overage`. `fetchedAt` is when Hyper received this event, and
 * every window in it shares that time. Info that is not a plain object
 * gives no windows. No windows means the caller emits nothing. This does
 * not invent a window the frame did not name. `dropped` names what was
 * lost reading the frame, for one diagnostic beside the windows.
 */
const limitWindows = (info: unknown, fetchedAt: number): ClaudeLimitWindows => {
  const frame = rateLimitFrameSchema.safeParse(info)
  if (!frame.success) return noWindows()
  const named = namedWindows(frame.data, fetchedAt)
  return {
    windows: withOverage(named.windows, frame.data, fetchedAt),
    dropped: named.dropped
  }
}

// One plan window in the SDK's `get_usage` answer. Its percentage is
// already 0-100.
const planWindowSchema = z.object({
  utilization: z.number().nullable().catch(null),
  resets_at: z.string().nullable().catch(null)
})

type PlanRateLimits = NonNullable<SDKControlGetUsageResponse['rate_limits']>

// Every fixed window the SDK names in `get_usage`, so a window a newer SDK
// adds fails the build until its length is decided here. `model_scoped`
// is a list of weekly windows; `extra_usage` is spend, not a window.
// Lengths come from `windowMinutes`, the one place a window's length is
// decided.
const planWindowMinutes = {
  five_hour: windowMinutes.five_hour,
  seven_day: windowMinutes.seven_day,
  seven_day_oauth_apps: windowMinutes.seven_day,
  seven_day_opus: windowMinutes.seven_day_opus,
  seven_day_sonnet: windowMinutes.seven_day_sonnet
} as const satisfies Record<
  Exclude<keyof PlanRateLimits, 'model_scoped' | 'extra_usage'>,
  number
>

// Looked up as an own key, so a name outside the SDK's list is left out.
const planMinutesByName: Readonly<Record<string, number>> = planWindowMinutes

// A per-model weekly window, named by the vendor.
const modelScopedWindowSchema = planWindowSchema.extend({
  display_name: z.string().min(1)
})

/**
 * The parts of the SDK's `get_usage` answer the limits read uses. The
 * SDK's type is a claim about Claude's reply; this is what is read.
 * Windows stay unparsed here: each one Hyper names is parsed alone, so a
 * window a newer Claude adds in another shape cannot hide the rest.
 */
const planUsageSchema = z.object({
  subscription_type: z.string().nullable().catch(null),
  rate_limits_available: z.boolean().nullable().catch(null),
  rate_limits: z.record(z.string(), z.unknown()).nullable().catch(null)
})

const planWindow = (
  name: string,
  window: z.infer<typeof planWindowSchema>,
  windowMinutes: number | null,
  fetchedAt: number,
  displayName?: string
): AccountLimitWindow => {
  const used = window.utilization
  const reset = Date.parse(window.resets_at ?? '')
  return {
    name,
    label: null,
    model: modelOf(displayName),
    usedPercent: used !== null && used >= 0 ? used : null,
    resetsAt: Number.isFinite(reset) ? reset : null,
    windowMinutes,
    status: null,
    fetchedAt
  }
}

// Each entry of `model_scoped` is its own weekly window. An entry not in
// the window shape is left out.
const modelScopedWindows = (
  value: unknown,
  fetchedAt: number
): AccountLimitWindow[] => {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry: unknown): AccountLimitWindow[] => {
    const window = modelScopedWindowSchema.safeParse(entry)
    if (!window.success) return []
    return [
      planWindow(
        window.data.display_name,
        window.data,
        null,
        fetchedAt,
        window.data.display_name
      )
    ]
  })
}

/**
 * Plan limits from an on-demand `get_usage` read. A plan the answer says
 * has no limits (an API key, Bedrock, Vertex) has no windows. An answer
 * that is not the shape above, or that says limits apply and sends none,
 * throws: it is never read as a plan without limits. A window Hyper does
 * not name, or one not in the window shape, is left out.
 */
const planLimits = (usage: unknown, fetchedAt: number): AccountLimits => {
  const read = planUsageSchema.safeParse(usage)
  if (!read.success) {
    throw ClaudeFailure.thrown(
      'provider-unavailable',
      'Claude sent plan limits Hyper cannot read.',
      usage
    )
  }
  const parsedRaw = jsonValueSchema.safeParse(usage)
  if (!parsedRaw.success)
    throw ClaudeFailure.thrown(
      'provider-unavailable',
      'Claude sent plan limits Hyper cannot read.',
      usage
    )
  const raw = parsedRaw.data
  const plan = textOrNull(read.data.subscription_type)
  if (read.data.rate_limits_available === false)
    return { plan, windows: [], credits: null, raw }
  const limits = read.data.rate_limits
  if (limits === null) {
    throw ClaudeFailure.thrown(
      'provider-unavailable',
      'Claude said plan limits apply but sent none.',
      usage
    )
  }
  const windows = Object.entries(limits).flatMap(
    ([name, value]): AccountLimitWindow[] => {
      if (name === 'model_scoped') return modelScopedWindows(value, fetchedAt)
      if (name === 'extra_usage') {
        const extra = z
          .object({ utilization: z.number().nullable() })
          .nullable()
          .safeParse(value)
        if (!extra.success || extra.data?.utilization == null) return []
        return [
          {
            name,
            label: null,
            model: null,
            usedPercent: extra.data.utilization,
            resetsAt: null,
            windowMinutes: null,
            status: null,
            fetchedAt
          }
        ]
      }
      const minutes = Object.hasOwn(planMinutesByName, name)
        ? planMinutesByName[name]
        : undefined
      if (minutes === undefined) return []
      const window = planWindowSchema.nullable().safeParse(value)
      if (!window.success || window.data === null) return []
      return [planWindow(name, window.data, minutes, fetchedAt)]
    }
  )
  return { plan, windows, credits: null, raw }
}

const overageAllowedSchema = z.object({
  overageStatus: vendorText,
  isUsingOverage: z.boolean().nullish().catch(null),
  overageInUse: z.boolean().nullish().catch(null)
})

/**
 * What blocks the turn, from one `rate_limit_info` and the windows read
 * from it: the `rejected` plan windows, none while overage is in use. A
 * rejected `overage` window beside them is only the fallback that is also
 * gone; alone, it is the block. The turn can go on only once all of them
 * have reset, so the reset is the latest of theirs, and null when one has
 * none; the name is that latest window's. Null when nothing blocks.
 */
const blocking = (
  info: unknown,
  windows: readonly AccountLimitWindow[]
): LimitEvidence | null => {
  const frame = rateLimitFrameSchema.safeParse(info)
  const overage = overageAllowedSchema.safeParse(
    frame.success ? frame.data : {}
  )
  const overageAllowed =
    overage.success &&
    (overage.data.overageStatus === 'allowed' ||
      overage.data.overageStatus === 'allowed_warning' ||
      overage.data.isUsingOverage === true ||
      overage.data.overageInUse === true)
  const rejected = windows.filter(window => window.status === 'rejected')
  const plan = rejected.filter(window => window.name !== 'overage')
  const blocked = overageAllowed
    ? rejected.filter(window => window.name === 'overage')
    : plan.length > 0
      ? plan
      : rejected
  const [first, ...rest] = blocked
  if (first === undefined) return null
  if (blocked.some(window => window.resetsAt === null))
    return rest.length === 0
      ? { resetsAt: null, limit: first.name }
      : { resetsAt: null }
  const latest = rest.reduce(
    (found, window) =>
      (window.resetsAt ?? 0) > (found.resetsAt ?? 0) ? window : found,
    first
  )
  return { resetsAt: latest.resetsAt, limit: latest.name }
}

export const ClaudeLimits = {
  windows: limitWindows,
  blocking,
  plan: planLimits
}
