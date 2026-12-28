import type { Failure } from '../../events/values.js'
import {
  captureThrownError,
  type FailureData,
  type FailureKind,
  HyperFailure
} from '../../failure.js'
import { grokProviderId } from './provider-id.js'
import { type GrokTerminalError, grokRpcErrorSchema } from './rpc-error.js'
import { record } from './state.js'

/** The data string `session/set_model` returned for a model id Grok does not have. */
const unknownModel = 'unknown model id'

type GrokErrorData = Exclude<GrokTerminalError['data'], string | undefined>

const dataObject = (
  error: GrokTerminalError | null | undefined
): GrokErrorData | null => {
  const data = error?.data
  if (data === undefined || typeof data === 'string') return null
  return data
}

const words = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim().length > 0) return value
  const error = grokRpcErrorSchema.parse(value)
  const message = error?.message?.trim() ?? ''
  const nested = dataObject(error)?.message?.trim() ?? ''
  const detail = typeof error?.data === 'string' ? error.data.trim() : ''
  const extra = nested.length > 0 ? nested : detail
  if (message.length > 0 && extra.length > 0 && message !== extra)
    return `${message}: ${extra}`
  if (extra.length > 0) return extra
  if (message.length > 0 && message.toLowerCase() !== 'internal error')
    return message
  return null
}

const kindOf = (
  error: GrokTerminalError | null | undefined
): FailureData['kind'] => {
  if (error?.data === unknownModel) return 'model-unavailable'
  const status = dataObject(error)?.http_status
  if (
    status === 401 ||
    (error?.code === -32000 &&
      error.message?.includes('Authentication required'))
  )
    return 'signed-out'
  if (status === 402 || status === 429) return 'limit-reached'
  if (status !== undefined && status >= 500 && status <= 599)
    return 'provider-unavailable'
  return 'other'
}

const missing = (method: string | undefined, raw: unknown): boolean => {
  if (method !== 'session/resume' && method !== 'session/load') return false
  const error = record(raw)
  return (
    error?.['code'] === -32603 &&
    record(error['data'])?.['code'] === 'FS_NOT_FOUND'
  )
}

type Evidence = {
  kind?: FailureData['kind']
  message?: string
  method?: string
  sessionId?: string
  turnId?: string
}

const toFailure = (raw: unknown, evidence: Evidence = {}) => {
  const error = grokRpcErrorSchema.parse(raw)
  const code = error?.code ?? record(raw)?.['code']
  const kind = missing(evidence.method, raw)
    ? 'conversation-missing'
    : code === 'ENOENT'
      ? 'not-installed'
      : kindOf(error)
  return {
    kind: kind === 'other' ? (evidence.kind ?? kind) : kind,
    provider: grokProviderId,
    message:
      evidence.message ??
      words(raw) ??
      error?.message ??
      (raw instanceof Error ? raw.message : 'Grok failed.'),
    resetsAt: null,
    vendorCode:
      typeof code === 'number' || typeof code === 'string' ? code : null,
    ...(raw === undefined ? {} : { raw: captureThrownError(raw) }),
    ...(evidence.sessionId === undefined
      ? {}
      : { sessionId: evidence.sessionId }),
    ...(evidence.turnId === undefined ? {} : { turnId: evidence.turnId })
  }
}

const refusal = (
  code: string,
  raw: unknown,
  evidence: Evidence = {}
): Failure => {
  const {
    resetsAt: _resetsAt,
    vendorCode,
    ...fields
  } = toFailure(raw, evidence)
  return { code, ...fields, ...(vendorCode == null ? {} : { vendorCode }) }
}

const thrown = (
  kind: FailureKind,
  message: string,
  raw?: unknown
): HyperFailure => {
  if (raw instanceof HyperFailure) {
    if (raw.provider !== undefined || raw.kind === 'hyper-unavailable')
      return raw
    return new HyperFailure(raw.kind, raw.message, {
      ...raw,
      provider: grokProviderId,
      cause: raw.cause
    })
  }
  const mapped = toFailure(raw, {
    kind,
    ...(words(raw) === null ? { message } : {})
  })
  return new HyperFailure(mapped.kind, mapped.message, {
    ...mapped,
    cause: raw
  })
}

export const GrokFailure = { toFailure, refusal, thrown, missing, words }
