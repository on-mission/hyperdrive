import type { Failure } from '../../events/values.js'
import {
  captureThrownError,
  type FailureData,
  type FailureKind,
  failureKindSchema,
  HyperFailure
} from '../../failure.js'
import { cursorProviderId } from './provider-id.js'

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/**
 * The codes the SDK (1.6.1 and 1.7.0) gives its own `RateLimitError`. A run's
 * `RunError` is a plain `{ message, code }`, so its code is the only sign.
 */
const rateLimitCodes: ReadonlySet<string> = new Set([
  'API_KEY_RATE_LIMIT',
  'FREE_USER_RATE_LIMIT_EXCEEDED',
  'FREE_USER_USAGE_LIMIT',
  'GENERIC_RATE_LIMIT_EXCEEDED',
  'GPT_4_VISION_PREVIEW_RATE_LIMIT',
  'OPENAI_RATE_LIMIT_EXCEEDED',
  'PRO_USER_RATE_LIMIT_EXCEEDED',
  'PRO_USER_USAGE_LIMIT',
  'RATE_LIMITED',
  'RATE_LIMITED_CHANGEABLE',
  'RESOURCE_EXHAUSTED',
  'rate_limited',
  'resource_exhausted'
])

type Evidence = {
  kind?: FailureData['kind']
  message?: string
  vendorCode?: string | number
  sessionId?: string
  turnId?: string
  model?: string
}

const toFailure = (error: unknown, evidence: Evidence = {}): FailureData => {
  const fields = object(error)
  const raw = fields['raw'] ?? error
  const details = object(raw)
  const code =
    evidence.vendorCode ??
    fields['code'] ??
    details['code'] ??
    object(details['cause'])['code']
  const kindClaim =
    details['name'] === 'HyperFailure'
      ? failureKindSchema.safeParse(details['kind'])
      : undefined
  const suppliedMessage =
    evidence.message ?? fields['message'] ?? details['message']
  const sdkModelRefusal =
    typeof suppliedMessage === 'string' &&
    /^Cannot use this model: [^\r\n]+\. Available models: [^\r\n]+\. Use Cursor\.models\.list\(\) to discover valid selections\.$/.test(
      suppliedMessage
    )
  // A model whose share is used up fails with this sentence alone, no code.
  const modelUsageLimit =
    typeof suppliedMessage === 'string' &&
    suppliedMessage.startsWith("You've hit your usage limit")
  const kind =
    evidence.kind ??
    (code === 'agent_not_found'
      ? 'conversation-missing'
      : code === 'ENOENT'
        ? 'not-installed'
        : code === 'model_not_found' || sdkModelRefusal
          ? 'model-unavailable'
          : fields['name'] === 'AuthenticationError' ||
              code === 'unauthenticated'
            ? 'signed-out'
            : modelUsageLimit ||
                fields['name'] === 'RateLimitError' ||
                (typeof code === 'string' && rateLimitCodes.has(code))
              ? 'limit-reached'
              : kindClaim?.success
                ? kindClaim.data
                : 'other')
  const reset = fields['reset'] ?? object(details['rateLimit'])['reset']
  const message =
    typeof suppliedMessage === 'string' && suppliedMessage.length > 0
      ? suppliedMessage
      : typeof error === 'string' && error.length > 0
        ? error
        : kind === 'signed-out'
          ? 'Cursor authentication failed.'
          : kind === 'limit-reached'
            ? 'Cursor rate limit reached.'
            : 'Cursor reported an error.'
  return {
    kind,
    provider: cursorProviderId,
    message,
    vendorCode:
      typeof code === 'string' || typeof code === 'number' ? code : null,
    resetsAt:
      kind === 'limit-reached' &&
      typeof reset === 'number' &&
      reset >= 0 &&
      Number.isSafeInteger(reset * 1000)
        ? reset * 1000
        : null,
    ...(raw === undefined || raw === null
      ? {}
      : { raw: captureThrownError(raw) }),
    ...(evidence.sessionId === undefined
      ? {}
      : { sessionId: evidence.sessionId }),
    ...(evidence.turnId === undefined ? {} : { turnId: evidence.turnId }),
    ...((code !== 'RATE_LIMITED_CHANGEABLE' && !modelUsageLimit) ||
    evidence.model === undefined
      ? {}
      : { model: evidence.model })
  }
}

const refusal = (
  code: string,
  error: unknown,
  evidence: Evidence = {}
): Failure => {
  const mapped = toFailure(error, evidence)
  return {
    code,
    kind: mapped.kind,
    message: mapped.message,
    provider: cursorProviderId,
    ...(mapped.raw === undefined ? {} : { raw: mapped.raw }),
    ...(mapped.vendorCode == null
      ? {}
      : {
          vendorCode: mapped.vendorCode,
          detail: { vendorCode: mapped.vendorCode }
        }),
    ...(mapped.resetsAt == null ? {} : { resetsAt: mapped.resetsAt }),
    ...(evidence.sessionId === undefined
      ? {}
      : { sessionId: evidence.sessionId }),
    ...(evidence.turnId === undefined ? {} : { turnId: evidence.turnId })
  }
}

const thrown = (
  fallbackKind: FailureKind,
  error?: unknown,
  evidence: Evidence = {}
): HyperFailure => {
  if (
    error instanceof HyperFailure &&
    (error.provider === cursorProviderId || error.kind === 'hyper-unavailable')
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

export const CursorFailure = { toFailure, refusal, thrown }
