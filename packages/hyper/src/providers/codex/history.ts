import { resolve } from 'node:path'
import { sum, tryit } from 'radash'
import { z } from 'zod'
import {
  type HistoryFileReader,
  type HistoryRecord,
  type HistoryScanner,
  historyFileReader
} from '../../usage/history.js'
import { type HistorySpeed, historySpeedSchema } from '../../usage/prices.js'
import { checkTokenIdentity } from '../../usage/tokens.js'
import type { Settings } from '../catalogue.js'
import { codexServiceTierOf } from './catalogue.js'
import { codexHome } from './environment.js'
import { codexPrices } from './prices.js'

// The request logic follows T3 Code's Codex usage reader (MIT,
// apps/server/src/provider/Drivers/codexUsage.ts at 90e275a): the same
// fields and the same handling of snapshots. Whether one request's counts
// agree is judged by Hyper's own identity policy instead (see `record`).

type Fields = Readonly<Record<string, unknown>>

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const timestampOf = (value: unknown): number | null => {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

const countSchema = z.number().int().nonnegative()

const codexUsageSchema = z.object({
  input_tokens: countSchema,
  cached_input_tokens: countSchema,
  cache_write_input_tokens: countSchema,
  output_tokens: countSchema,
  reasoning_output_tokens: countSchema,
  total_tokens: countSchema
})

type CodexUsage = z.infer<typeof codexUsageSchema>

// Every key of `CodexUsage`, from its schema, so none can be left out.
const usageKeys = codexUsageSchema.keyof().options

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

const isCodexUsage = (
  usage: Readonly<Record<keyof CodexUsage, unknown>>
): usage is CodexUsage => usageKeys.every(key => isCount(usage[key]))

// The arithmetic guard: every count whole and non-negative. Snapshot
// differences pass through it too, so a counter that went down is caught.
// Whether the counts agree with each other is the identity, judged once
// per record in `record`.
const counted = (
  usage: Readonly<Record<keyof CodexUsage, unknown>>
): CodexUsage | null => (isCodexUsage(usage) ? usage : null)

const readUsage = (value: unknown): CodexUsage | null => {
  if (!isFields(value)) return null
  const input = value['input_tokens']
  const output = value['output_tokens']
  if (typeof input !== 'number' || typeof output !== 'number') return null
  return counted({
    input_tokens: input,
    cached_input_tokens: value['cached_input_tokens'] ?? 0,
    cache_write_input_tokens: value['cache_write_input_tokens'] ?? 0,
    output_tokens: output,
    reasoning_output_tokens: value['reasoning_output_tokens'] ?? 0,
    total_tokens: value['total_tokens'] ?? input + output
  })
}

const combine = (
  left: CodexUsage | null,
  right: CodexUsage,
  sign: 1 | -1
): CodexUsage | null => {
  const at = (key: keyof CodexUsage) => (left?.[key] ?? 0) + sign * right[key]
  return counted({
    input_tokens: at('input_tokens'),
    cached_input_tokens: at('cached_input_tokens'),
    cache_write_input_tokens: at('cache_write_input_tokens'),
    output_tokens: at('output_tokens'),
    reasoning_output_tokens: at('reasoning_output_tokens'),
    total_tokens: at('total_tokens')
  })
}

const sameUsage = (left: CodexUsage, right: CodexUsage) =>
  usageKeys.every(key => left[key] === right[key])

// What a request bills as is fixed when it is read. A null speed is a
// request no thread settings line came before: the rollout records none.
const attributionSchema = z.object({
  timestampMs: z.number(),
  model: z.string(),
  speed: historySpeedSchema.nullable()
})

type Attribution = z.infer<typeof attributionSchema>

const pendingSchema = attributionSchema.extend({ usage: codexUsageSchema })

type Pending = z.infer<typeof pendingSchema>

// The reader's state between lines. It is saved as JSON beside the
// cache, so an absent value is null, never undefined.
const codexStateSchema = z.object({
  model: z.string(),
  speed: historySpeedSchema.nullable(),
  sessionId: z.string(),
  /** The thread that spawned this one as a subagent. */
  parentSessionId: z.string().nullable(),
  /** `session_meta.model_provider`, when the rollout names one. */
  modelProvider: z.string().nullable(),
  sawSessionMeta: z.boolean(),
  lastUsageSignature: z.string().nullable(),
  lastCumulative: codexUsageSchema.nullable(),
  latestCumulativeAtMs: z.number().nullable(),
  sequenceStartSignature: z.string().nullable(),
  pending: z.array(pendingSchema).nullable(),
  requestLedgerActive: z.boolean(),
  suppressingForkCopies: z.boolean(),
  forkCopyAnchorMs: z.number(),
  requestOrdinal: countSchema,
  malformed: countSchema
})

type State = z.infer<typeof codexStateSchema>

/** Missing, default and standard tiers bill as standard; `fast` is `priority`. */
const speedOfTier = (tier: unknown): HistorySpeed =>
  tier === 'priority' || tier === 'fast'
    ? 'fast'
    : tier === 'ultrafast'
      ? 'ultrafast'
      : 'standard'

/** Forks copy parent history in a burst; real child usage comes later. */
const forkCopyMaxGapMs = 1000

// A fork is the user's own new thread, so only a subagent spawn names
// a parent. Both copy the earlier thread's history in a burst.
const isFork = (payload: Fields): boolean =>
  typeof payload['forked_from_id'] === 'string'

const spawnParentOf = (payload: Fields): string | null => {
  const source = isFields(payload['source']) ? payload['source'] : null
  const subagent =
    source && isFields(source['subagent']) ? source['subagent'] : null
  const spawn =
    subagent && isFields(subagent['thread_spawn'])
      ? subagent['thread_spawn']
      : null
  return spawn && typeof spawn['parent_thread_id'] === 'string'
    ? spawn['parent_thread_id']
    : null
}

const isForkCopy = (state: State, timestampMs: number): boolean => {
  if (!state.suppressingForkCopies) return false
  if (timestampMs - state.forkCopyAnchorMs < forkCopyMaxGapMs) {
    state.forkCopyAnchorMs = timestampMs
    return true
  }
  state.suppressingForkCopies = false
  state.lastUsageSignature = null
  return false
}

const dateBaseline = (state: State, timestampMs: number) => {
  state.latestCumulativeAtMs = Math.max(
    state.latestCumulativeAtMs ?? timestampMs,
    timestampMs
  )
}

const rebase = (state: State, cumulative: CodexUsage, timestampMs: number) => {
  state.lastCumulative = cumulative
  dateBaseline(state, timestampMs)
  state.pending = null
  if (cumulative.input_tokens + cumulative.output_tokens === 0) {
    state.sequenceStartSignature = null
  }
}

const noteMalformed = (state: State, count = 1) => {
  state.malformed += count
}

// Requests read from `token_usage_record` lines without a response id are
// billed only when the snapshot's growth equals their sum exactly.
const bridged = (
  previous: CodexUsage | null,
  cumulative: CodexUsage,
  last: CodexUsage,
  pending: readonly Pending[] | null
): Pending[] | null => {
  if (
    previous === null ||
    pending === null ||
    usageKeys.some(
      key =>
        cumulative[key] - previous[key] !==
        sum(pending, request => request.usage[key])
    )
  ) {
    return null
  }
  const final = pending.at(-1)
  if (final === undefined) return null
  const remainder = combine(final.usage, last, -1)
  if (remainder === null) return null
  return [...pending.slice(0, -1), { ...final, usage: remainder }].filter(
    request => request.usage.input_tokens + request.usage.output_tokens > 0
  )
}

const discarded = (pending: readonly Pending[] | null, last: CodexUsage) => {
  const final = pending?.at(-1)
  if (pending === null || final === undefined) return 0
  return pending.length - (sameUsage(final.usage, last) ? 1 : 0)
}

/**
 * One request, its identity judged by the one policy in usage/tokens.ts
 * exactly as the live Codex path judges it (codex/usage.ts `countedFrom`),
 * so a request Hyper counted live counts the same here. Per clause:
 * `total != input + output` keeps the request and its numbers;
 * `reasoning > output` keeps the request with reasoning unknown;
 * `cachedRead + cacheCreation > input` keeps the request and its numbers.
 * Codex reports no extended cache writes, so that clause cannot break.
 * A request that breaks any clause is counted as malformed.
 */
const record = (
  state: State,
  usage: CodexUsage,
  attribution: Attribution,
  dedupeKey: string | null
): HistoryRecord => {
  // Two distinct snapshot requests can have the same millisecond and
  // identical usage. Keep their position in the rollout in the copy key.
  const ordinal = state.requestOrdinal++
  // Codex's `input_tokens` already includes cached reads and writes.
  const identity = checkTokenIdentity({
    input: usage.input_tokens,
    cachedRead: usage.cached_input_tokens,
    cacheCreation: usage.cache_write_input_tokens,
    output: usage.output_tokens,
    reasoning: usage.reasoning_output_tokens,
    total: usage.total_tokens
  })
  if (identity.clauses.length > 0) noteMalformed(state)
  return {
    timestampMs: attribution.timestampMs,
    model: attribution.model,
    speed: attribution.speed,
    // OpenAI's prices only: Azure, an open model or another base URL
    // bills elsewhere. A rollout that names no provider is OpenAI's.
    priced: state.modelProvider === null || state.modelProvider === 'openai',
    vendorSessionId: state.sessionId,
    parentVendorSessionId: state.parentSessionId,
    tokens: {
      input: usage.input_tokens,
      cachedRead: usage.cached_input_tokens,
      cacheCreation: usage.cache_write_input_tokens,
      // Codex reports only the total write; the tier split is unknown.
      cacheCreationExtended: null,
      output: usage.output_tokens,
      reasoning: identity.tokens.reasoning
    },
    // A request copied into a second file (a moved rollout) has the same
    // session, time and counts, and counts once.
    dedupeKey:
      dedupeKey ??
      JSON.stringify([state.sessionId, attribution.timestampMs, usage, ordinal])
  }
}

// One `token_count` line's counters, read against the state before it.
type CountedLine = {
  readonly last: CodexUsage
  /** The cumulative baseline before this line. */
  readonly previous: CodexUsage | null
  readonly timestampMs: number
}

type LastOnlyLine = CountedLine & {
  /** `last` as JSON: the same counters twice in a row are one request. */
  readonly signature: string
}

type SnapshotLine = CountedLine & {
  readonly cumulative: CodexUsage
  /** The newest baseline's time before this line. */
  readonly latestAt: number | null
  /** The unidentified requests read before this line. */
  readonly pending: Pending[] | null
}

/**
 * Requests read earlier that a line with only `last_token_usage` bills
 * before its own: none. Null when the line bills nothing: a repeat, or
 * counters that would take the baseline below zero.
 */
const lastOnlyUnreported = (
  state: State,
  line: LastOnlyLine
): Pending[] | null => {
  const { last, previous, signature, timestampMs } = line
  if (signature === state.lastUsageSignature) return null
  const advanced = combine(previous, last, 1)
  if (advanced === null) {
    noteMalformed(state)
    return null
  }
  state.lastCumulative = advanced
  dateBaseline(state, timestampMs)
  return []
}

/**
 * Requests read earlier that a line with a cumulative snapshot bills
 * before its own: the pending requests its growth accounts for exactly.
 * Null when the line bills nothing: a replayed restart, or a snapshot
 * that agrees with neither `last` nor the pending requests.
 */
const snapshotUnreported = (
  state: State,
  line: SnapshotLine
): Pending[] | null => {
  const { cumulative, last, previous, latestAt, pending, timestampMs } = line
  // A session resumed in a new Codex process restarts its counters.
  const restarted = sameUsage(cumulative, last)
  const sequenceStart = JSON.stringify([timestampMs, last])
  if (restarted && sequenceStart === state.sequenceStartSignature) {
    state.lastCumulative = previous
    if (latestAt === null) state.latestCumulativeAtMs = null
    return null
  }
  if (restarted) {
    state.sequenceStartSignature = sequenceStart
    return []
  }
  const lowered =
    previous !== null && usageKeys.some(key => cumulative[key] < previous[key])
  const rewound = lowered && latestAt !== null && timestampMs > latestAt
  const reconciled =
    previous === null || rewound
      ? combine(cumulative, last, -1) !== null
      : usageKeys.every(key => cumulative[key] - previous[key] === last[key])
  if (reconciled && rewound) noteMalformed(state, discarded(pending, last))
  if (reconciled) return []
  const filled = bridged(previous, cumulative, last, pending)
  if (filled !== null) return filled
  const replayed =
    latestAt !== null &&
    (timestampMs < latestAt ||
      (timestampMs === latestAt &&
        lowered &&
        cumulative.input_tokens + cumulative.output_tokens > 0))
  if (replayed) state.lastCumulative = previous
  if (replayed && pending !== null) state.pending = pending
  noteMalformed(state)
  return null
}

const tokenCount = (
  state: State,
  info: Fields,
  timestampMs: number
): HistoryRecord[] => {
  const last = readUsage(info['last_token_usage'])
  const raw = info['total_token_usage']
  const hasCumulative = raw !== undefined && raw !== null
  const cumulative = hasCumulative ? readUsage(raw) : null

  if (isForkCopy(state, timestampMs)) {
    // Copied history is billed in the parent, but sets the child's baseline.
    const signature = last === null ? null : JSON.stringify(last)
    if (cumulative !== null) rebase(state, cumulative, timestampMs)
    else if (
      !hasCumulative &&
      last !== null &&
      signature !== state.lastUsageSignature
    ) {
      state.lastCumulative = combine(state.lastCumulative, last, 1)
      dateBaseline(state, timestampMs)
    }
    state.lastUsageSignature = signature
    return []
  }

  // Identified request records are authoritative; snapshots only rebase.
  if (state.requestLedgerActive) {
    if (cumulative !== null) rebase(state, cumulative, timestampMs)
    return []
  }

  const previous = state.lastCumulative
  const latestAt = state.latestCumulativeAtMs
  const pending = state.pending
  if (cumulative !== null) rebase(state, cumulative, timestampMs)
  if (last === null || (hasCumulative && cumulative === null)) {
    noteMalformed(state)
    return []
  }
  // Zero counters report context size, not a request.
  if (last.input_tokens + last.output_tokens === 0) {
    state.lastUsageSignature = null
    return []
  }
  if (
    cumulative !== null &&
    previous !== null &&
    sameUsage(cumulative, previous)
  ) {
    return []
  }
  const signature = JSON.stringify(last)
  const unreported =
    cumulative === null
      ? lastOnlyUnreported(state, { last, previous, signature, timestampMs })
      : snapshotUnreported(state, {
          cumulative,
          last,
          previous,
          latestAt,
          pending,
          timestampMs
        })
  if (unreported === null) return []
  state.lastUsageSignature = signature
  return [
    ...unreported.map(request => record(state, request.usage, request, null)),
    record(
      state,
      last,
      { timestampMs, model: state.model, speed: state.speed },
      null
    )
  ]
}

// Whether a line at `timestampMs` falls in a fork's copy burst, without
// moving the burst on: only `isForkCopy` changes the state.
const inForkCopyBurst = (state: State, timestampMs: number | null): boolean =>
  timestampMs !== null &&
  state.suppressingForkCopies &&
  timestampMs - state.forkCopyAnchorMs < forkCopyMaxGapMs

const usageRecord = (
  state: State,
  payload: Fields,
  timestampMs: number | null
): HistoryRecord[] => {
  const usage = readUsage(payload['usage'])
  if (timestampMs === null || usage === null || state.model === '') {
    // A usage record that cannot be read, or put under a time and a
    // model, is a request left out. A fork's copies are skipped, uncounted.
    if (!inForkCopyBurst(state, timestampMs)) noteMalformed(state)
    return []
  }
  if (isForkCopy(state, timestampMs)) return []
  const responseId = payload['response_id']
  const attribution = {
    timestampMs,
    model: state.model,
    speed: state.speed
  }
  if (typeof responseId === 'string' && responseId.length > 0) {
    const pending = state.pending ?? []
    state.requestLedgerActive = true
    for (const request of pending) {
      state.lastCumulative = combine(state.lastCumulative, request.usage, 1)
    }
    state.lastCumulative = combine(state.lastCumulative, usage, 1)
    dateBaseline(state, timestampMs)
    state.pending = null
    return [
      ...pending.map(request => record(state, request.usage, request, null)),
      record(
        state,
        usage,
        attribution,
        JSON.stringify([state.sessionId, responseId])
      )
    ]
  }
  state.requestLedgerActive = false
  state.pending = [...(state.pending ?? []), { ...attribution, usage }]
  return []
}

const sessionMeta = (
  state: State,
  payload: Fields,
  timestampMs: number | null
): HistoryRecord[] => {
  // Copied ancestor metas would misattribute later records.
  if (state.sawSessionMeta) return []
  state.sawSessionMeta = true
  const id = payload['id'] ?? payload['session_id']
  if (typeof id === 'string') state.sessionId = id
  if (typeof payload['model_provider'] === 'string') {
    state.modelProvider = payload['model_provider']
  }
  const parent = spawnParentOf(payload)
  state.parentSessionId = parent
  if (timestampMs !== null && (parent !== null || isFork(payload))) {
    state.suppressingForkCopies = true
    state.forkCopyAnchorMs = timestampMs
  }
  return []
}

const turnContext = (state: State, payload: Fields): HistoryRecord[] => {
  state.requestLedgerActive = false
  if (typeof payload['model'] === 'string') state.model = payload['model']
  return []
}

// The service tier carries forward until the thread's settings change.
const threadSettings = (state: State, payload: Fields): HistoryRecord[] => {
  const settings = isFields(payload['thread_settings'])
    ? payload['thread_settings']
    : {}
  state.speed = speedOfTier(settings['service_tier'])
  return []
}

const tokenCountLine = (
  state: State,
  payload: Fields,
  timestampMs: number | null
): HistoryRecord[] => {
  const info = isFields(payload['info']) ? payload['info'] : null
  if (info === null) return []
  if (timestampMs !== null && state.model !== '') {
    return tokenCount(state, info, timestampMs)
  }
  // Counters with no time or no model yet are requests left out. Zero
  // counters report context size and a fork's copies are skipped:
  // neither is counted.
  const last = readUsage(info['last_token_usage'])
  const zero = last !== null && last.input_tokens + last.output_tokens === 0
  if (!zero && !inForkCopyBurst(state, timestampMs)) noteMalformed(state)
  return []
}

/**
 * Every rollout line the reader handles, in the order a line is matched:
 * by the line's own `type`, or by its payload's. The file reader's
 * markers come from this list too, so a handled line is never skipped.
 */
const handledLines: readonly {
  readonly type: string
  readonly on: 'line' | 'payload'
  readonly read: (
    state: State,
    payload: Fields,
    timestampMs: number | null
  ) => HistoryRecord[]
}[] = [
  { type: 'session_meta', on: 'line', read: sessionMeta },
  { type: 'turn_context', on: 'line', read: turnContext },
  { type: 'thread_settings_applied', on: 'payload', read: threadSettings },
  { type: 'token_usage_record', on: 'line', read: usageRecord },
  { type: 'token_count', on: 'payload', read: tokenCountLine }
]

/**
 * The requests in one Codex rollout line. Reads session, turn and token
 * fields only, never message text. A `token_count` names no model, so
 * the latest `turn_context` model carries forward.
 */
const codexRecords = (state: State, line: Fields): HistoryRecord[] => {
  const payload = isFields(line['payload']) ? line['payload'] : null
  if (payload === null) return []
  const handled = handledLines.find(
    ({ type, on }) => (on === 'line' ? line : payload)['type'] === type
  )
  return handled?.read(state, payload, timestampOf(line['timestamp'])) ?? []
}

const initialCodexState = (): State => ({
  model: '',
  speed: null,
  sessionId: '',
  parentSessionId: null,
  modelProvider: null,
  sawSessionMeta: false,
  lastUsageSignature: null,
  lastCumulative: null,
  latestCumulativeAtMs: null,
  sequenceStartSignature: null,
  pending: null,
  requestLedgerActive: false,
  suppressingForkCopies: false,
  forkCopyAnchorMs: 0,
  requestOrdinal: 0,
  malformed: 0
})

// `saved` has passed `codexStateSchema`. The scanner mutates its own
// copy, never the state the cache keeps.
const codexScanner = (saved?: State): HistoryScanner<State> => {
  const state =
    saved === undefined ? initialCodexState() : structuredClone(saved)
  return {
    line: raw => {
      const [parseError, parsed] = tryit((): unknown => JSON.parse(raw))()
      if (parseError !== undefined) {
        noteMalformed(state)
        return []
      }
      return isFields(parsed) ? codexRecords(state, parsed) : []
    },
    malformed: () => state.malformed,
    pending: () => state.pending?.length ?? 0,
    save: () => structuredClone(state)
  }
}

// The speed a Hyper session asked for. Codex runs a session with no
// speed setting at the tier in the user's own Codex settings, which
// Hyper does not know: null, billed as standard.
const sessionSpeed = (settings: Settings): HistorySpeed | null => {
  const tier = codexServiceTierOf(settings)
  return tier === null ? null : speedOfTier(tier)
}

/**
 * Codex's rollouts: `<home>/sessions/**\/*.jsonl`, and the archived ones
 * in `<home>/archived_sessions`, where home is the one `codexHome`
 * resolves. A rollout seen in both counts once.
 */
export const codexHistory = (input: { home?: string }): HistoryFileReader =>
  historyFileReader({
    folders: [
      resolve(codexHome(input), 'sessions'),
      resolve(codexHome(input), 'archived_sessions')
    ],
    // Metadata lines carry the model and session even without usage.
    markers: handledLines.map(({ type }) => JSON.stringify(type)),
    stateSchema: codexStateSchema,
    scanner: codexScanner,
    sessionSpeed,
    prices: codexPrices
  })
