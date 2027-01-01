import { z } from 'zod'
import { instantSchema } from './events/instant.js'
import { type JsonValue, jsonValueSchema } from './events/json.js'
import type { Failure } from './events/values.js'
import type { ProviderSupport } from './providers/index.js'

export const failureKindSchema = z.enum([
  'signed-out',
  'limit-reached',
  'not-installed',
  'version-too-old',
  'provider-unavailable',
  'hyper-unavailable',
  'model-unavailable',
  'context-too-long',
  'sequence-capacity',
  'conversation-missing',
  'unsupported-by-provider',
  'invalid-request',
  'session-not-found',
  'already-running',
  'unauthorized',
  'cancelled',
  'other'
])

/**
 * What went wrong, in terms shared by every provider.
 *
 * @useDeclaredType
 */
export type FailureKind = z.infer<typeof failureKindSchema>
/** The capability an `unsupported-by-provider` failure names. */
export type FailureCapability =
  | keyof ProviderSupport
  | 'commands.withoutSession'
  | 'goalPause'
  | 'goalTokenBudget'

const capabilities = {
  harnessOptions: true,
  changeModel: true,
  images: true,
  handoff: true,
  fork: true,
  hostTools: true,
  vendorTurns: true,
  work: true,
  turnDiff: true,
  continueTurn: true,
  limitReset: true,
  questions: true,
  approvalNotes: true,
  toolImages: true,
  toolUi: true,
  messageRoles: true,
  commandsFromText: true,
  compaction: true,
  vendorTools: true,
  commands: true,
  'commands.withoutSession': true,
  goals: true,
  goalPause: true,
  goalTokenBudget: true
} satisfies Record<FailureCapability, true>

const capabilitySchema = z.custom<FailureCapability>(
  value => typeof value === 'string' && Object.hasOwn(capabilities, value)
)

/**
 * A refusal a caller tells apart from others with the same kind, so it
 * never reads the message: `already-on-provider` refuses a switch to the
 * provider the session is already on, which a caller may read as already
 * switched. `stale-handoff` refuses a switch whose handoff no longer matches
 * the conversation; build a new one. `restart-required` refuses what the
 * running agent can't do: restart it with `restartAgent()` and call again.
 * From `changeSelection()` it means the session is busy: call again when it is
 * idle, and Hyper restarts the agent itself.
 */
export const hyperRefusalSchema = z.enum([
  'already-on-provider',
  'command-id-conflict',
  'restart-required',
  'stale-handoff',
  'fork-index-not-ready',
  'turn-running'
])

/**
 * A refusal to tell apart from others of the same kind.
 *
 * @useDeclaredType
 */
export type HyperRefusal = z.infer<typeof hyperRefusalSchema>

export const failureDataSchema = z.object({
  kind: failureKindSchema,
  message: z.string(),
  provider: z.string().optional(),
  sessionId: z.string().optional(),
  turnId: z.string().optional(),
  model: z.string().optional(),
  host: z.object({ platform: z.string(), arch: z.string() }).optional(),
  /** When the harness says this limit resets. Null: the harness did not say. */
  resetsAt: instantSchema.nullable().optional(),
  /**
   * The harness's own name for the limit that refused the turn: the same
   * string as that window's `name` in `limits` events and `planLimits()`.
   * Absent when the harness named none.
   */
  limit: z.string().min(1).optional(),
  vendorCode: z.union([z.string(), z.number()]).nullable().optional(),
  capability: z
    .union([
      capabilitySchema,
      // A failure saved before the rename.
      z.literal('messageKinds').transform(() => 'messageRoles' as const)
    ])
    .optional(),
  refusal: hyperRefusalSchema.optional().catch(undefined),
  /** Hyper cannot say whether the message arrived. Do not send it as a new message; repeating with the same command id never delivers it twice. */
  delivery: z.literal('unknown').optional(),
  raw: jsonValueSchema.optional()
})

/**
 * A failure's fields. `raw` is the harness's original error.
 *
 * @useDeclaredType
 */
export type FailureData = z.infer<typeof failureDataSchema>

type FailureOptions = Omit<Partial<FailureData>, 'message' | 'kind'> & {
  cause?: unknown
  refusal?: HyperRefusal | undefined
}

/**
 * The error every Hyper call throws. `raw` is the harness's original error,
 * when there is one.
 */
export class HyperFailure extends Error {
  readonly kind: FailureKind
  readonly refusal: HyperRefusal | undefined
  readonly delivery: FailureData['delivery']
  readonly sessionId: FailureData['sessionId']
  readonly provider: FailureData['provider']
  readonly turnId: FailureData['turnId']
  readonly model: FailureData['model']
  readonly host: FailureData['host']
  readonly resetsAt: FailureData['resetsAt']
  readonly limit: FailureData['limit']
  readonly vendorCode: FailureData['vendorCode']
  readonly capability: FailureData['capability']
  readonly raw: FailureData['raw']

  constructor(
    kind: FailureKind,
    message: string,
    options: FailureOptions = {}
  ) {
    super(message, { cause: options.cause })
    this.name = 'HyperFailure'
    this.kind = kind
    this.refusal = options.refusal
    this.delivery = options.delivery
    this.sessionId = options.sessionId
    this.provider = options.provider
    this.turnId = options.turnId
    this.model = options.model
    this.host = options.host
    this.resetsAt = options.resetsAt
    this.limit = options.limit
    this.vendorCode = options.vendorCode
    this.capability = options.capability
    this.raw = options.raw
  }
}

export const validFailureAttribution = ({
  kind,
  provider,
  capability,
  raw,
  vendorCode
}: Omit<FailureData, 'message'>): boolean => {
  if (kind === 'unsupported-by-provider')
    return !!provider && capability !== undefined && raw === undefined
  if (capability !== undefined) return false
  if (kind === 'provider-unavailable') return !!provider
  if (kind === 'hyper-unavailable')
    return (
      provider === undefined && vendorCode === undefined && raw === undefined
    )
  return true
}

export const hyperFailureFieldsSchema = failureDataSchema.extend({
  refusal: hyperRefusalSchema.optional().catch(undefined)
})

export type HyperFailureFields = z.infer<typeof hyperFailureFieldsSchema>

/** Fields shared by thrown, served and durably recorded failures. */
export const failureFields = (failure: HyperFailure): HyperFailureFields => {
  const {
    kind,
    message,
    refusal,
    delivery,
    sessionId,
    provider,
    turnId,
    model,
    host,
    resetsAt,
    limit,
    vendorCode,
    capability,
    raw
  } = failure
  return {
    kind,
    message,
    ...(refusal === undefined ? {} : { refusal }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(provider === undefined ? {} : { provider }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(model === undefined ? {} : { model }),
    ...(host === undefined ? {} : { host }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(limit === undefined ? {} : { limit }),
    ...(vendorCode === undefined ? {} : { vendorCode }),
    ...(capability === undefined ? {} : { capability }),
    ...(raw === undefined ? {} : { raw })
  }
}

export const failureFromFields = (
  fields: HyperFailureFields,
  options: { sessionId?: string | undefined } = {}
): HyperFailure =>
  new HyperFailure(fields.kind, fields.message, {
    ...fields,
    sessionId: fields.sessionId ?? options.sessionId
  })

/** Convert an internal operation refusal at the public call boundary. */
export const operationFailure = (
  failure: Failure,
  context: Pick<
    FailureOptions,
    'sessionId' | 'provider' | 'turnId' | 'cause' | 'refusal'
  > = {}
): HyperFailure => {
  const { code, message, detail } = failure
  const parsed = failureKindSchema.safeParse(code)
  const restart = code === 'restart-required'
  const kind =
    failure.kind ??
    (restart
      ? 'invalid-request'
      : code === 'resume-target-missing' || code === 'resume-unavailable'
        ? 'conversation-missing'
        : parsed.success
          ? parsed.data
          : 'other')
  return new HyperFailure(kind, message, {
    ...(restart ? { refusal: 'restart-required' as const } : {}),
    ...context,
    ...failure,
    cause: context.cause ?? detail ?? code
  })
}

export const unsupportedByProvider = (
  provider: string,
  capability: FailureCapability,
  message: string,
  sessionId?: string
): HyperFailure =>
  new HyperFailure('unsupported-by-provider', message, {
    provider,
    capability,
    sessionId
  })

/** Preserve each serializable field in a thrown error. */
export function captureErrorFields(error: unknown): JsonValue {
  function errorValueText(value: unknown): string {
    try {
      return String(value)
    } catch {
      return '[unreadable value]'
    }
  }

  const ancestors = new WeakSet<object>()
  function encode(value: unknown): JsonValue {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean'
    )
      return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value !== 'object' || ancestors.has(value))
      return errorValueText(value)

    ancestors.add(value)
    function read(object: object, key: string): JsonValue {
      try {
        return encode(Reflect.get(object, key))
      } catch (cause) {
        return errorValueText(cause)
      }
    }
    try {
      if (Array.isArray(value))
        return Array.from({ length: value.length }, (_, index) =>
          read(value, String(index))
        )
      const keys = new Set(Object.keys(value))
      if (value instanceof Error) {
        keys.add('name')
        keys.add('message')
        if ('stack' in value) keys.add('stack')
        if ('cause' in value) keys.add('cause')
      } else if ('toJSON' in value) {
        const toJSON: unknown = Reflect.get(value, 'toJSON')
        if (typeof toJSON === 'function') {
          const json: unknown = toJSON.call(value)
          return json === value
            ? Object.fromEntries([...keys].map(key => [key, read(value, key)]))
            : encode(json)
        }
      }
      return Object.fromEntries([...keys].map(key => [key, read(value, key)]))
    } catch {
      return errorValueText(value)
    } finally {
      ancestors.delete(value)
    }
  }
  return encode(error)
}

/** JSON evidence for an exception that would otherwise lose its own fields. */
export const captureThrownError = (error: unknown): JsonValue =>
  error instanceof HyperFailure && error.raw !== undefined
    ? error.raw
    : captureErrorFields(error)

/** Preserve a failed command receipt even if its diagnostic cause is not JSON. */
export const savedFailureCause = (cause: unknown): JsonValue | undefined => {
  if (cause === undefined) return undefined
  const ancestors = new Set<object>()
  const unavailable = (kind: string): JsonValue => ({ unavailable: kind })
  const visit = (value: unknown): JsonValue => {
    if (
      value === null ||
      typeof value === 'boolean' ||
      typeof value === 'string'
    )
      return value
    if (typeof value === 'number')
      return Number.isFinite(value) ? value : { number: String(value) }
    if (typeof value === 'bigint') return { bigint: String(value) }
    if (typeof value !== 'object') return unavailable(typeof value)
    if (ancestors.has(value)) return unavailable('circular')
    ancestors.add(value)
    try {
      if (value instanceof Uint8Array)
        return {
          encoding: 'base64',
          bytes: Buffer.from(value).toString('base64')
        }
      if (value instanceof Date)
        return {
          date: Number.isNaN(value.getTime()) ? null : value.toISOString()
        }
      if (value instanceof Map)
        return {
          map: [...value].map(([key, item]) => [visit(key), visit(item)])
        }
      if (value instanceof Set) return { set: [...value].map(visit) }
      const properties = Object.getOwnPropertyDescriptors(value)
      const read = (key: string): JsonValue => {
        if (key === 'stack' && value instanceof Error) return visit(value.stack)
        const property = properties[key]
        return property === undefined
          ? unavailable('missing')
          : 'value' in property
            ? visit(property.value)
            : unavailable('accessor')
      }
      if (Array.isArray(value))
        return Array.from({ length: value.length }, (_, index) =>
          read(String(index))
        )
      if (
        value instanceof WeakMap ||
        value instanceof WeakSet ||
        value instanceof Promise
      )
        return unavailable(
          value instanceof WeakMap
            ? 'WeakMap'
            : value instanceof WeakSet
              ? 'WeakSet'
              : 'Promise'
        )
      const entries = Object.keys(properties)
        .filter(
          key =>
            properties[key]?.enumerable ||
            (value instanceof Error &&
              ['message', 'stack', 'cause', 'name'].includes(key))
        )
        .map(key => [key, read(key)] as const)
      if (value instanceof Error && !Object.hasOwn(properties, 'name'))
        entries.push(['name', value.name])
      const symbolFields = Object.getOwnPropertySymbols(value)
      if (symbolFields.length > 0)
        return {
          properties: Object.fromEntries(entries),
          symbolProperties: symbolFields.map(key => {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)
            return [
              String(key),
              descriptor && 'value' in descriptor
                ? visit(descriptor.value)
                : unavailable('accessor')
            ]
          })
        }
      return Object.fromEntries(entries)
    } catch {
      return unavailable('unreadable object')
    } finally {
      ancestors.delete(value)
    }
  }
  return visit(cause)
}

export const unreachable = (_value: never): never => {
  throw new HyperFailure('other', 'The session manager hit an unexpected case.')
}

/** A failure in diagnostic words. */
export type FailureDetail = {
  kind: FailureKind
  message: string
  // The cause's errno code and message, or null when the cause is not text
  // or an Error (a structured cause is written by whoever made it).
  cause: string | null
  // The stack, for a verbose local diagnostic, or null when there is none.
  stack: string | null
}

const causeText = (cause: unknown): string | null => {
  if (typeof cause === 'string') return cause
  if (!(cause instanceof Error)) return null
  const code = 'code' in cause ? cause.code : undefined
  const message = cause.message
  return typeof code === 'string' ? `${code}: ${message}` : message
}

/**
 * What a local diagnostic may say about any thrown value: its kind, its
 * message and its cause. Total: it never throws while describing.
 */
export const describeFailure = (error: unknown): FailureDetail => {
  if (!(error instanceof Error)) {
    return {
      kind: 'other',
      message: 'A value that is not an Error was thrown.',
      cause: null,
      stack: null
    }
  }
  return {
    kind: error instanceof HyperFailure ? error.kind : 'other',
    message: error.message,
    cause: causeText(error.cause),
    stack: error.stack === undefined ? null : error.stack
  }
}

/** One failure as `kind: message; cause=...`, for a report line. */
export const failureText = (error: unknown): string => {
  const detail = describeFailure(error)
  const cause = detail.cause === null ? '' : `; cause=${detail.cause}`
  return `${detail.kind}: ${detail.message}${cause}`
}
