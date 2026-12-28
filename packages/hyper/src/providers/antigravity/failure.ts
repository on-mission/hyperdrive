import type { Failure } from '../../events/values.js'
import {
  captureThrownError,
  type FailureData,
  type FailureKind,
  HyperFailure
} from '../../failure.js'
import type { FoldOutput } from '../contract.js'
import type { Body } from './index.js'
import { antigravityProviderId } from './provider-id.js'

/**
 * agy says a session it cannot load does not exist. ACP's resource-not-found
 * code, or a message that says so. Anything else is agy's own failure.
 */
export const missingSession = (error: {
  code?: number
  message?: string
}): boolean =>
  error.code === -32002 ||
  /not found|does not exist|no such session|unknown session/i.test(
    error.message ?? ''
  )

/** The reset time agy names in its quota text, as an instant, or null. */
const quotaReset =
  /Quota pool exhausted[\s\S]*?Resets in ([0-9]{1,4})h([0-5]?[0-9])m([0-5]?[0-9])s/
export const quotaLine =
  /^\n?⚠ Quota pool exhausted\. Contact your administrator to enable overages\. Resets in ([0-9]{1,4})h([0-5]?[0-9])m([0-5]?[0-9])s\.\n?$/

/** agy's own quota text, read with the time it arrived: the reset instant it gives. */
export const resetAt = (
  text: string,
  arrivedAt: number,
  line: RegExp
): number | null => {
  const match = line.exec(text)
  if (match === null) return null
  const duration =
    ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000
  return Number.isSafeInteger(arrivedAt + duration)
    ? arrivedAt + duration
    : null
}

type Evidence = {
  kind?: FailureData['kind']
  message?: string
  at?: number
  resetsAt?: number
  sessionId?: string
  turnId?: string
}

const object = (error: unknown): Record<string, unknown> =>
  error !== null && typeof error === 'object' && !Array.isArray(error)
    ? (error as Record<string, unknown>)
    : {}

const toFailure = (error: unknown, evidence: Evidence = {}): FailureData => {
  const data = object(error)
  const code = data['code'] ?? object(data['cause'])['code']
  const message =
    evidence.message ||
    (typeof data['message'] === 'string' ? data['message'] : '') ||
    (typeof error === 'string' ? error : '') ||
    'Antigravity reported an error.'
  const reset =
    evidence.resetsAt ??
    (evidence.at === undefined
      ? null
      : resetAt(message, evidence.at, quotaReset))
  const kind =
    evidence.kind ??
    (code === -32000 && message === 'Authentication required'
      ? 'signed-out'
      : code === 'ENOENT'
        ? 'not-installed'
        : code === -32602 && /^Unknown model ID:/.test(message)
          ? 'model-unavailable'
          : reset !== null
            ? 'limit-reached'
            : 'other')
  return {
    kind,
    provider: antigravityProviderId,
    message,
    vendorCode:
      typeof code === 'string' || typeof code === 'number' ? code : null,
    resetsAt: reset,
    ...(error === undefined ? {} : { raw: captureThrownError(error) }),
    ...(evidence.sessionId === undefined
      ? {}
      : { sessionId: evidence.sessionId }),
    ...(evidence.turnId === undefined ? {} : { turnId: evidence.turnId })
  }
}

const refusal = (
  code: string,
  error: unknown,
  evidence: Evidence = {}
): Failure => {
  const mapped = toFailure(error, evidence)
  const data = object(error)['data']
  return {
    code,
    kind: mapped.kind,
    message: mapped.message,
    provider: antigravityProviderId,
    ...(mapped.raw === undefined ? {} : { raw: mapped.raw }),
    ...(mapped.vendorCode == null ? {} : { vendorCode: mapped.vendorCode }),
    ...(mapped.resetsAt == null ? {} : { resetsAt: mapped.resetsAt }),
    ...(mapped.sessionId === undefined ? {} : { sessionId: mapped.sessionId }),
    ...(mapped.turnId === undefined ? {} : { turnId: mapped.turnId }),
    detail: {
      vendorCode: mapped.vendorCode ?? null,
      ...(data === undefined ? {} : { vendorData: captureThrownError(data) })
    }
  }
}

const thrown = (
  fallbackKind: FailureKind,
  error?: unknown,
  evidence: Evidence = {}
): HyperFailure => {
  if (
    error instanceof HyperFailure &&
    (error.provider === antigravityProviderId ||
      error.kind === 'hyper-unavailable')
  )
    return error
  const mapped = toFailure(error, evidence)
  return new HyperFailure(
    mapped.kind === 'other' ? fallbackKind : mapped.kind,
    mapped.message,
    {
      ...mapped,
      cause: error
    }
  )
}

const startup = (
  error: unknown,
  evidence: Evidence = {}
): FoldOutput<Body> => ({
  type: 'problem',
  failure: refusal('antigravity-startup-failed', error, {
    ...evidence,
    ...(error === undefined ? { message: 'Antigravity refused to start.' } : {})
  }),
  options: ['restart-agent']
})

export const AntigravityFailure = { toFailure, refusal, thrown, startup }
