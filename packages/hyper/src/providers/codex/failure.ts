import type { Failure, JsonValue } from '../../events/values.js'
import {
  captureThrownError,
  type FailureData,
  type FailureKind,
  HyperFailure
} from '../../failure.js'
import type { CodexTurnError } from './notifications.js'
import { codexProviderId } from './provider-id.js'

const kindOf = (variant: string | null | undefined): FailureData['kind'] => {
  switch (variant) {
    case 'unauthorized':
      return 'signed-out'
    case 'usageLimitExceeded':
    case 'rateLimitExceeded':
    case 'sessionBudgetExceeded':
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
    case 'gatewaySpendLimitExceeded':
      return 'limit-reached'
    case 'contextWindowExceeded':
      return 'context-too-long'
    case 'modelNotFound':
      return 'model-unavailable'
    case 'serverOverloaded':
    case 'internalServerError':
    case 'flexUnavailable':
    case 'policyCapacityUnavailable':
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts':
      return 'provider-unavailable'
    default:
      return 'other'
  }
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const variantOf = (value: unknown): string | null =>
  typeof value === 'string' ? value : (Object.keys(object(value))[0] ?? null)
const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
] as const

// Codex's own sentence: "Try again at {time}." or "... or try again at
// {time}.", where {time} is `%-I:%M %p` on the day it wrote it, else
// `%b %-d{st|nd|rd|th}, %Y %-I:%M %p`, in its local time.
const resetSentence =
  /(?:^|\s)[Tt]ry again at (?:([A-Z][a-z]{2}) ([1-9]\d?)(st|nd|rd|th), (\d{4}) )?(1[0-2]|[1-9]):([0-5]\d) (AM|PM)\.(?=\s|$)/g

const daySuffix = (day: number): string =>
  day >= 11 && day <= 13
    ? 'th'
    : day % 10 === 1
      ? 'st'
      : day % 10 === 2
        ? 'nd'
        : day % 10 === 3
          ? 'rd'
          : 'th'

/**
 * The instant Codex's sentence names, read in this machine's time zone,
 * where Codex runs. Codex drops the seconds, so it is the start of the
 * next minute. The time-only form is on the local day of `at`, when the
 * sentence arrived. Null when the message holds no such sentence. Codex
 * names no window for its limit, so a Codex failure carries no `limit`.
 */
const resetFromMessage = (message: string, at: number): number | null => {
  // Codex ends its message with the sentence: the last one is its own.
  const match = [...message.matchAll(resetSentence)].at(-1)
  if (match === undefined) return null
  const [, month, day, suffix, year, hour, minute, meridiem] = match
  const arrived = new Date(at)
  const monthIndex =
    month === undefined
      ? arrived.getMonth()
      : months.indexOf(month as (typeof months)[number])
  const date = day === undefined ? arrived.getDate() : Number(day)
  const fullYear = year === undefined ? arrived.getFullYear() : Number(year)
  if (monthIndex === -1 || (suffix !== undefined && suffix !== daySuffix(date)))
    return null
  const hours = (Number(hour) % 12) + (meridiem === 'PM' ? 12 : 0)
  const local = new Date(fullYear, monthIndex, date, hours, Number(minute))
  if (
    local.getFullYear() !== fullYear ||
    local.getMonth() !== monthIndex ||
    local.getDate() !== date ||
    local.getHours() !== hours
  )
    return null
  // A clock time that falls back happens twice; the later one is never early.
  const later = new Date(local.getTime() + 60 * 60 * 1000)
  const instant =
    later.getHours() === hours && later.getMinutes() === local.getMinutes()
      ? later
      : local
  return instant.getTime() + 60 * 1000
}

type Evidence = {
  readonly raw?: JsonValue
  readonly kind?: FailureData['kind']
  readonly message?: string
  readonly sessionId?: string
  readonly turnId?: string
  /** When the error arrived; without it no reset is read from the message. */
  readonly at?: number
}

const toFailure = (error: unknown, evidence: Evidence = {}): FailureData => {
  const data = object(error)
  const details = object(data['data'])
  const info = data['codexErrorInfo'] ?? details['codexErrorInfo']
  const variant = variantOf(info)
  // Codex reports a missing or rejected sign-in as a connection failure
  // carrying the vendor's 401.
  const status =
    variant === null
      ? undefined
      : object(object(info)[variant])['httpStatusCode']
  const kind =
    evidence.kind ?? (status === 401 ? 'signed-out' : kindOf(variant))
  const code = data['code']
  const vendorCode =
    typeof code === 'number' || typeof code === 'string' ? code : variant
  const message =
    evidence.message ??
    (typeof data['message'] === 'string' && data['message'].length > 0
      ? data['message']
      : typeof error === 'string' && error.length > 0
        ? error
        : 'Codex reported an error.')
  return {
    kind,
    provider: codexProviderId,
    message,
    resetsAt:
      kind === 'limit-reached' && evidence.at !== undefined
        ? resetFromMessage(message, evidence.at)
        : null,
    vendorCode,
    ...(evidence.sessionId === undefined
      ? {}
      : { sessionId: evidence.sessionId }),
    ...(evidence.turnId === undefined ? {} : { turnId: evidence.turnId }),
    ...(error === undefined
      ? {}
      : { raw: evidence.raw ?? captureThrownError(error) })
  }
}

const turn = (
  completion: CodexTurnError | null | undefined,
  earlier: CodexTurnError | null | undefined,
  context: Pick<Evidence, 'sessionId' | 'turnId' | 'at'>
): FailureData => {
  const source = completion?.codexErrorInfo
    ? completion
    : (earlier ?? completion)
  const raw =
    source !== undefined &&
    source !== null &&
    earlier &&
    completion &&
    source !== completion
      ? { completion: completion.raw, earlier: earlier.raw }
      : source?.raw
  return toFailure(source?.raw, {
    ...context,
    ...(raw === undefined ? {} : { raw }),
    message: completion?.message || earlier?.message || 'Codex failed the turn.'
  })
}

const rpc = (error: unknown, at?: number): FailureData =>
  toFailure(error, at === undefined ? {} : { at })

const refusal = (
  code: string,
  error: unknown,
  evidence: Evidence = {}
): Failure => {
  const mapped = toFailure(error, evidence)
  return {
    code,
    message: mapped.message,
    kind: mapped.kind,
    provider: codexProviderId,
    ...(mapped.raw === undefined ? {} : { raw: mapped.raw }),
    ...(mapped.resetsAt == null ? {} : { resetsAt: mapped.resetsAt }),
    ...(mapped.vendorCode == null
      ? {}
      : {
          vendorCode: mapped.vendorCode,
          detail: { vendorCode: mapped.vendorCode }
        }),
    ...(mapped.sessionId === undefined ? {} : { sessionId: mapped.sessionId }),
    ...(mapped.turnId === undefined ? {} : { turnId: mapped.turnId })
  }
}

const thrown = (
  kind: FailureKind,
  message: string,
  error?: unknown
): HyperFailure => {
  if (error instanceof HyperFailure) {
    if (error.provider !== undefined || error.kind === 'hyper-unavailable')
      return error
    return new HyperFailure(error.kind, message, {
      ...error,
      provider: codexProviderId,
      cause: error
    })
  }
  return new HyperFailure(kind, message, {
    ...toFailure(error, { message, kind }),
    cause: error
  })
}

export const CodexFailure = {
  toFailure,
  turn,
  rpc,
  refusal,
  thrown,
  resetFromMessage
}
