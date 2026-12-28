import { z } from 'zod'
import { TurnFailure } from '../../events/schema.js'
import type { Failure, JsonValue } from '../../events/values.js'
import {
  captureThrownError,
  type FailureData,
  type FailureKind,
  failureKindSchema,
  HyperFailure
} from '../../failure.js'
import type { ProcessExit } from '../../platform/index.js'
import { claudeProviderId } from './provider-id.js'
import type {
  SDKAssistantMessageError,
  SDKResultErrorFields,
  SDKResultSuccessFields
} from './sdk-types.js'

// The fields read here, from the SDK's two result types (copied in
// sdk-types.ts, checked against the SDK): `result` and `api_error_status`
// exist only on the success member.
type ClaudeFailedResult = SDKResultSuccessFields | SDKResultErrorFields

// What the last admitted root assistant frame said of its typed error, held
// and passed as one value: the error, whether the frame was flagged as an
// API error message, and the generation and sent-message stamps it came
// with. There is none (`null`) when that frame carried no typed error, so a
// flag or a generation cannot exist without the error it describes.
type AssistantEvidence = {
  error: SDKAssistantMessageError
  apiErrorMessage: boolean
  generation: string
  stamps: readonly string[]
  raw?: JsonValue
}

// Where the failed result came from: the root generation the stream last
// opened (`null` when none is known) and the sent messages the result names.
type ResultOrigin = {
  generation: string | null
  stamps: readonly string[]
}

// Whether the remembered error is of the result's own generation. With a
// known root generation the two must be the same; with none, the result and
// the error must share a stamp. Either way, when both carry stamps they
// must share one.
const ofGeneration = (
  evidence: AssistantEvidence | null,
  origin: ResultOrigin
): boolean => {
  if (evidence === null) return false
  const shared = origin.stamps.some(id => evidence.stamps.includes(id))
  return (
    (origin.generation === null
      ? origin.stamps.length > 0 && evidence.stamps.length > 0 && shared
      : evidence.generation === origin.generation) &&
    (origin.stamps.length === 0 || evidence.stamps.length === 0 || shared)
  )
}

// Classify structured SDK error codes without guessing from message text.
const kindOf = (code: string | null | undefined): TurnFailure['kind'] => {
  switch (code) {
    case 'ENOENT':
      return 'not-installed'
    case 'claude_code_version_too_old':
      return 'version-too-old'
    case 'authentication_error':
    case 'authentication_failed':
      return 'signed-out'
    case 'rate_limit':
    case 'usage_limit':
    case 'rate_limit_error':
      return 'limit-reached'
    case 'model_not_found':
      return 'model-unavailable'
    case 'context_length_exceeded':
    case 'prompt_too_long':
      return 'context-too-long'
    case 'overloaded':
    case 'overloaded_error':
    case 'server_error':
      return 'provider-unavailable'
    default:
      return 'other'
  }
}

// A word of a frame as the record and the raw log may carry it: the word
// when the shared builder passes it as a vendor's error name, else null. The
// types call these enums, but a frame can carry any string.
const word = TurnFailure.vendorCode.name

// The HTTP status as the raw log may carry it: the number only when the
// shared builder makes a code of it, so the log and the record share one
// bound.
const httpStatus = (status: number | null | undefined): number | null =>
  status != null && TurnFailure.vendorCode.http(status) !== null ? status : null

// The first source present names the code: the HTTP status, else the
// assistant frame's error member, else the terminal reason, else a
// non-success subtype. `completed` on a failed result says the loop ended,
// not why the turn failed, and the member `unknown` names no error, so
// neither is a source: each falls through to the next. The shared builders
// (`TurnFailure.vendorCode`) bound both forms: a word that is not a short
// safe identifier gives no code, so no frame text reaches a field that is
// shown and logged, and an HTTP status outside 100-599 is not a status and
// is skipped.
//
// Beside the code it says which source named it, and why there is none: a
// status out of range, or a word that failed the check. Those are fixed
// words and booleans for the raw log, never the frame's own text.
const codeOf = (
  result: ClaudeFailedResult,
  assistantError: SDKAssistantMessageError | null
): {
  code: string | null
  source: 'http' | 'assistant-error' | 'terminal-reason' | 'subtype' | 'none'
  rejectedUnsafe: boolean
  statusOutOfRange: boolean
} => {
  // The SDK types the status on the success member only. It is read wherever
  // the frame carries it, as before.
  const carried = 'api_error_status' in result ? result.api_error_status : null
  const http = TurnFailure.vendorCode.http(carried)
  if (http !== null) {
    return {
      code: http,
      source: 'http',
      rejectedUnsafe: false,
      statusOutOfRange: false
    }
  }
  const member = assistantError === 'unknown' ? null : assistantError
  const reason =
    result.terminal_reason === 'completed' ? null : result.terminal_reason
  const named =
    member ?? reason ?? (result.subtype === 'success' ? null : result.subtype)
  const code = word(named)
  return {
    code,
    source:
      member != null
        ? 'assistant-error'
        : reason != null
          ? 'terminal-reason'
          : result.subtype !== 'success'
            ? 'subtype'
            : 'none',
    rejectedUnsafe: named != null && code === null,
    statusOutOfRange: carried != null
  }
}

// The one reading of a failed result. The record (`result`) and its
// explanation (`explain`) are both projections of it, so the explanation
// cannot say something the record was not built from.
const read = (
  failed: ClaudeFailedResult,
  evidence: AssistantEvidence | null,
  origin: ResultOrigin
) => {
  const assistantError = evidence === null ? null : evidence.error
  const errorOfGeneration = ofGeneration(evidence, origin)
  const apiError =
    failed.subtype === 'success' &&
    failed.is_error &&
    failed.terminal_reason === 'api_error'
  const typedError = evidence?.apiErrorMessage === true && errorOfGeneration
  return {
    apiError,
    typedError,
    assistantError,
    errorOfGeneration,
    kind:
      failed.is_error && typedError
        ? kindOf(assistantError)
        : ('other' as const),
    code: codeOf(failed, assistantError),
    // `result` is taken as Claude Code's own sentence only with all of: a
    // failed result (`is_error`) whose `terminal_reason` is `api_error`, and
    // an admitted root assistant frame of the same generation carrying a
    // typed `error` with `is_api_error_message: true`. That flag is the
    // provenance; only the unknown-model case was captured live
    // (unknown-model.jsonl in the failure-class captures). The SDK documents
    // nothing about `result`; in any other result it may be the model's
    // final answer, so it is not taken.
    message: apiError && typedError ? failed.result || null : null
  }
}

/** What a provider read about the limit that refused a turn. */
export type LimitEvidence = {
  readonly resetsAt: number | null
  readonly limit?: string
}

type Evidence = {
  kind?: FailureData['kind']
  message?: string
  vendorCode?: string | number | null
  resetsAt?: number | null
  limit?: string | undefined
  sessionId?: string
  turnId?: string
}

const toFailure = (error: unknown, evidence: Evidence = {}): FailureData => {
  const payload =
    error !== null && typeof error === 'object' && !Array.isArray(error)
      ? (error as Record<string, unknown>)
      : {}
  const nested =
    payload['error'] !== null && typeof payload['error'] === 'object'
      ? (payload['error'] as Record<string, unknown>)
      : {}
  const cause =
    payload['cause'] !== null && typeof payload['cause'] === 'object'
      ? (payload['cause'] as Record<string, unknown>)
      : {}
  const code =
    evidence.vendorCode ??
    nested['code'] ??
    payload['code'] ??
    payload['type'] ??
    nested['type'] ??
    cause['code']
  const internal =
    payload['name'] === 'HyperFailure'
      ? failureKindSchema.safeParse(payload['kind'])
      : undefined
  const reportedKind = kindOf(typeof code === 'string' ? code : null)
  // setModel throws an SDK Error with this sentence and no error code.
  const missingModel =
    payload['name'] === 'Error' &&
    typeof payload['message'] === 'string' &&
    /^Model '[^\r\n]+' not found$/.test(payload['message'])
  const kind =
    evidence.kind ??
    (internal?.success
      ? internal.data
      : reportedKind === 'other' && missingModel
        ? 'model-unavailable'
        : reportedKind)
  const message =
    evidence.message ||
    (typeof payload['message'] === 'string' ? payload['message'] : '') ||
    (typeof error === 'string' ? error : '') ||
    'Claude reported an error.'
  return {
    provider: claudeProviderId,
    kind,
    message,
    vendorCode:
      typeof code === 'string' || typeof code === 'number' ? code : null,
    resetsAt: kind === 'limit-reached' ? (evidence.resetsAt ?? null) : null,
    ...(kind === 'limit-reached' && evidence.limit !== undefined
      ? { limit: evidence.limit }
      : {}),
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
  const data = toFailure(error, evidence)
  return {
    code,
    kind: data.kind,
    message: data.message,
    provider: claudeProviderId,
    ...(data.raw === undefined ? {} : { raw: data.raw }),
    ...(data.vendorCode == null ? {} : { vendorCode: data.vendorCode }),
    ...(data.resetsAt == null ? {} : { resetsAt: data.resetsAt }),
    ...(data.limit === undefined ? {} : { limit: data.limit }),
    ...(data.sessionId === undefined ? {} : { sessionId: data.sessionId }),
    ...(data.turnId === undefined ? {} : { turnId: data.turnId })
  }
}

const thrown = (
  fallbackKind: FailureKind,
  message: string,
  error?: unknown
): HyperFailure => {
  if (error instanceof HyperFailure && error.kind === 'hyper-unavailable')
    return error
  const data = toFailure(error, { message })
  const kind = error instanceof HyperFailure ? error.kind : data.kind
  return new HyperFailure(kind === 'other' ? fallbackKind : kind, message, {
    ...data,
    ...(error instanceof HyperFailure
      ? {
          resetsAt: error.resetsAt,
          limit: error.limit,
          vendorCode: error.vendorCode,
          capability: error.capability,
          raw:
            error.raw ??
            (error.cause === undefined
              ? undefined
              : captureThrownError(error.cause))
        }
      : {}),
    cause: error
  })
}

const usageLimitSchema = z.object({
  rate_limit_type: z.string().min(1).optional().catch(undefined),
  resets_at: z.number().nonnegative()
})

/**
 * The limit a retry waits on, from `api_retry.usage_limit`: present only
 * while Claude waits inside the turn for a usage limit to reset
 * (`CLAUDE_CODE_RETRY_WATCHDOG`). `resets_at` is unix seconds.
 */
const usageLimitWait = (value: unknown): LimitEvidence | null => {
  const parsed = usageLimitSchema.safeParse(value)
  if (!parsed.success) return null
  const ms = parsed.data.resets_at * 1000
  return {
    resetsAt: Number.isSafeInteger(ms) ? ms : null,
    ...(parsed.data.rate_limit_type === undefined
      ? {}
      : { limit: parsed.data.rate_limit_type })
  }
}

/** Classify only a failed terminal result; earlier notices never vote. */
const result = (
  failed: ClaudeFailedResult,
  evidence: AssistantEvidence | null,
  origin: ResultOrigin,
  limit: LimitEvidence | null = null,
  options: {
    raw?: JsonValue
    sessionId?: string
    turnId?: string
    fallback?: string
  } = {}
): FailureData => {
  const { kind, code, message, typedError } = read(failed, evidence, origin)
  const rawResult = options.raw ?? captureThrownError(failed)
  const data =
    rawResult !== null &&
    typeof rawResult === 'object' &&
    !Array.isArray(rawResult)
      ? rawResult
      : {}
  const startup = data['startup_failure_reason']
  const missing = startup === 'resume_target_not_found'
  const words = Array.isArray(data['errors'])
    ? data['errors']
        .filter((line): line is string => typeof line === 'string')
        .join('\n')
    : ''
  const raw =
    typedError && evidence?.raw !== undefined
      ? { result: rawResult, assistant: evidence.raw }
      : rawResult
  const vendorCode = missing
    ? 'resume_target_not_found'
    : code.source === 'http' && 'api_error_status' in failed
      ? failed.api_error_status
      : code.code
  return toFailure(raw, {
    ...options,
    kind: missing
      ? 'conversation-missing'
      : startup === 'cli_version_too_old' ||
          (typeof data['error'] === 'object' &&
            data['error'] !== null &&
            !Array.isArray(data['error']) &&
            data['error']['code'] === 'claude_code_version_too_old')
        ? 'version-too-old'
        : kind,
    message:
      words ||
      (typeof data['result'] === 'string' ? data['result'] : '') ||
      message ||
      options.fallback ||
      'Claude could not finish the turn.',
    vendorCode: vendorCode ?? null,
    resetsAt: limit?.resetsAt ?? null,
    limit: limit?.limit
  })
}

/**
 * Why `result` wrote what it wrote, for the raw log: fixed words, booleans
 * and one count. Never the message, the code's rejected word or any other
 * text of the frame.
 */
const explain = (
  failed: ClaudeFailedResult,
  evidence: AssistantEvidence | null,
  origin: ResultOrigin
): {
  apiErrorGate: boolean
  typedErrorPresent: boolean
  apiErrorMessage: boolean
  errorOfGeneration: boolean
  messageState:
    | 'kept'
    | 'empty'
    | 'no-typed-error'
    | 'unproven-error'
    | 'not-api-error'
  resultLength: number
  codeSource: ReturnType<typeof codeOf>['source']
  codeRejectedUnsafe: boolean
  statusOutOfRange: boolean
} => {
  const {
    apiError,
    typedError,
    assistantError,
    errorOfGeneration,
    code,
    message
  } = read(failed, evidence, origin)
  return {
    apiErrorGate: apiError,
    typedErrorPresent: assistantError !== null,
    apiErrorMessage: evidence?.apiErrorMessage === true,
    errorOfGeneration,
    messageState: !apiError
      ? 'not-api-error'
      : message === null
        ? assistantError === null
          ? 'no-typed-error'
          : typedError
            ? 'empty'
            : 'unproven-error'
        : 'kept',
    resultLength:
      'result' in failed && typeof failed.result === 'string'
        ? failed.result.length
        : 0,
    codeSource: code.source,
    codeRejectedUnsafe: code.rejectedUnsafe,
    statusOutOfRange: code.statusOutOfRange
  }
}

/**
 * The typed inputs `result` read, bounded for the raw log: each enum word
 * only when it passes the safe-word check (else null and its `Unsafe` flag),
 * the HTTP status only when it is a status.
 */
const signals = (
  failed: ClaudeFailedResult,
  evidence: AssistantEvidence | null
) => {
  const assistantError = evidence === null ? null : evidence.error
  return {
    subtype: word(failed.subtype),
    subtypeUnsafe: failed.subtype != null && word(failed.subtype) === null,
    isError: failed.is_error === true,
    terminalReason: word(failed.terminal_reason),
    terminalReasonUnsafe:
      failed.terminal_reason != null && word(failed.terminal_reason) === null,
    apiErrorStatus: httpStatus(
      'api_error_status' in failed ? failed.api_error_status : null
    ),
    assistantError: word(assistantError),
    assistantErrorUnsafe:
      assistantError != null && word(assistantError) === null
  }
}

// The parts of an exit as the raw log may carry them: each only when the
// shared builder makes a code of it alone, so the log and the record share
// one bound.
const exitSignals = (
  exit: ProcessExit | null
): {
  exitObserved: boolean
  status: number | null
  signal: NodeJS.Signals | null
} => ({
  exitObserved: exit !== null,
  status:
    exit !== null &&
    TurnFailure.vendorCode.exit({ status: exit.status, signal: null }) !== null
      ? exit.status
      : null,
  signal:
    exit !== null &&
    TurnFailure.vendorCode.exit({ status: null, signal: exit.signal }) !== null
      ? exit.signal
      : null
})

export type ClaudeAssistantEvidence = AssistantEvidence

export const ClaudeFailure = {
  toFailure,
  refusal,
  thrown,
  result,
  explain,
  signals,
  exitSignals,
  kindOf,
  usageLimitWait,
  word
}
