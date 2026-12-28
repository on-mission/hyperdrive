import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import {
  type AccountLimits,
  accountLimitWindowSchema
} from '../../events/schema.js'
import { HyperFailure } from '../../failure.js'
import type { RpcReply } from './probe.js'

export const signedInText = 'You are logged in with grok.com.'

/** 2.0.25 prints this when the saved session is a Cursor login. */
export const signedInCursorText = 'You are logged in with cursor.com.'

export const signedOutText = 'You are not authenticated.'

const billingResultSchema = z.object({
  subscription_tier: z.string().min(1).nullish().catch(null)
})

export type ModelsAuth =
  | { kind: 'in'; line: string }
  | { kind: 'out'; line: string }
  | { kind: 'unknown' }

export type BillingError = Extract<RpcReply, { kind: 'error' }>['error']

/** The account module owns when a held blocked observation needs a fresh read. */
const textOrNull = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null || value.length === 0) return null
  return value
}

export const modelsAuth = (stdout: string): ModelsAuth => {
  const line = stdout.split('\n')[0]?.replace(/\r$/, '').trim() ?? ''
  if (line === signedInText || line === signedInCursorText) {
    return { kind: 'in', line }
  }
  if (line === signedOutText) return { kind: 'out', line }
  return { kind: 'unknown' }
}

export const billingAuthRequired = (error: BillingError): boolean =>
  error.code === -32000 &&
  (error.message ?? '').includes('Authentication required')

/** -32601: this Grok build has no billing method. The plan is unknown. */
export const billingMethodMissing = (error: BillingError): boolean =>
  error.code === -32601

export const readPlan = (result: JsonValue): string | null => {
  const parsed = billingResultSchema.safeParse(result)
  if (!parsed.success) {
    throw new HyperFailure(
      'provider-unavailable',
      'Grok did not report its plan.',
      {
        provider: 'grok-cli',
        raw: result,
        cause: parsed.error
      }
    )
  }
  return textOrNull(parsed.data.subscription_tier)
}

const billingPeriodSchema = z.object({
  start: z.string().min(1).nullish().catch(null),
  end: z.string().min(1).nullish().catch(null)
})

const billingLimitsSchema = z.object({
  subscription_tier: z.string().min(1).nullish().catch(null),
  config: z
    .object({
      currentPeriod: billingPeriodSchema.nullish().catch(null)
    })
    .nullish()
    .catch(null)
})

const billingPercentSchema = z.object({
  config: z.object({
    creditUsagePercent: z.number()
  })
})

const epochMs = (text: string | null | undefined): number | null => {
  if (text === undefined || text === null) return null
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) return null
  return ms
}

/** Account limits from Grok's billing response. */
export const readLimits = (
  result: JsonValue,
  fetchedAt: number
): AccountLimits | null => {
  const parsed = billingLimitsSchema.safeParse(result)
  if (!parsed.success) return null
  const percent = billingPercentSchema.safeParse(result)
  const reading = percent.success
    ? percent.data.config.creditUsagePercent
    : null
  // The window schema owns what a valid percent is. A reading it rejects
  // would make a consumer reject the whole ready status. Null means unknown.
  const accepted = accountLimitWindowSchema.shape.usedPercent.safeParse(reading)
  const usedPercent = accepted.success ? accepted.data : null
  const period = parsed.data.config?.currentPeriod
  const start = epochMs(period?.start)
  const end = epochMs(period?.end)
  const resetsAt =
    end !== null && Number.isSafeInteger(end) && end >= 0 ? end : null
  const span =
    start !== null && end !== null && end >= start ? end - start : null
  const minutes = span === null ? null : span / 60_000
  const windowMinutes =
    minutes !== null && Number.isSafeInteger(minutes) ? minutes : null
  return {
    plan: textOrNull(parsed.data.subscription_tier),
    credits: null,
    raw: result,
    windows:
      usedPercent === null && resetsAt === null && windowMinutes === null
        ? []
        : [
            {
              name: 'credits',
              label: null,
              model: null,
              usedPercent,
              resetsAt,
              windowMinutes,
              status: null,
              fetchedAt
            }
          ]
  }
}
