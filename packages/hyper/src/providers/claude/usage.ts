import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { isUsageEmpty, type UsageTokens } from '../../events/schema.js'
import {
  checkTokenIdentity,
  type TokenIdentity,
  type TokenIdentityClause
} from '../../usage/tokens.js'

// A count the frame omits or sends malformed is null. Zero stays zero.
const vendorCount = z
  .number()
  .int()
  .nonnegative()
  .nullish()
  .catch(null)
  .transform(value => value ?? null)

// The advisor entry's wire type is `advisor_message`. Only `message` and
// `fallback_message` are a model call. Anything else, including a type
// this list does not name, is not context.
const iterationTypeSchema = z
  .enum(['message', 'compaction', 'advisor_message', 'fallback_message'])
  .optional()
  .catch(undefined)

// An entry that is not an object at all is `malformed`, so the context
// read can tell it apart from a known non-call entry.
const iterationSchema = z
  .object({
    type: iterationTypeSchema,
    input_tokens: vendorCount,
    cache_read_input_tokens: vendorCount,
    cache_creation_input_tokens: vendorCount,
    output_tokens: vendorCount
  })
  .transform(entry => ({ ...entry, malformed: false }))

// The 1-hour write count. A missing or malformed object is null and a
// missing or malformed count is undefined, so the rest of `usage` still
// parses; the field is then omitted, never stored as null.
const cacheCreationSchema = z
  .object({
    ephemeral_1h_input_tokens: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .catch(undefined)
  })
  .nullable()
  .optional()
  .catch(null)

const usageSchema = z.object({
  input_tokens: vendorCount,
  cache_read_input_tokens: vendorCount,
  cache_creation_input_tokens: vendorCount,
  cache_creation: cacheCreationSchema,
  output_tokens: vendorCount,
  output_tokens_details: z
    .object({ thinking_tokens: vendorCount })
    .nullable()
    .optional()
    .catch(null),
  iterations: z
    .array(
      iterationSchema.catch({
        type: undefined,
        input_tokens: null,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        output_tokens: null,
        malformed: true
      })
    )
    .nullable()
    .optional()
    .catch(null)
})

type ParsedUsage = z.infer<typeof usageSchema>

/** The sum of every count, or null when any count is missing. */
const sumOrNull = (...counts: readonly (number | null)[]): number | null =>
  counts.reduce<number | null>(
    (sum, count) => (sum === null || count === null ? null : sum + count),
    0
  )

const promptTokens = (
  input: number | null,
  cacheRead: number | null,
  cacheCreation: number | null
): number | null => sumOrNull(input, cacheRead, cacheCreation)

const mainLoopCountKeys = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens'
] as const satisfies readonly (keyof ParsedUsage)[]

export type ClaudeMainLoopCountKey = (typeof mainLoopCountKeys)[number]

/**
 * Expected keys the object does not name, in `mainLoopCountKeys` order.
 * A key present as null or 0 is present, not missing.
 */
const missingCountKeys = (
  usage: Record<string, unknown>
): readonly ClaudeMainLoopCountKey[] =>
  mainLoopCountKeys.filter(key => !Object.hasOwn(usage, key))

const readableCountSchema = z.number().int().nonnegative()

const rawUsageSchema = z.record(z.string(), z.unknown())

/**
 * A main-loop count present, not null, and not a non-negative integer.
 * `usageSchema` reads such a count as missing (null).
 */
const unreadableCount = (usage: Record<string, unknown>): boolean =>
  mainLoopCountKeys.some(key => {
    const value = usage[key]
    if (value === undefined || value === null) return false
    return !readableCountSchema.safeParse(value).success
  })

/**
 * The object names none of the expected main-loop counts. That is vendor
 * field drift, not a silent zero: no usage event, and one diagnostic.
 */
const noExpectedFields = (usage: Record<string, unknown>): boolean =>
  mainLoopCountKeys.every(key => !Object.hasOwn(usage, key))

/**
 * Why context occupancy is unknown. `no iterations`: the list is absent or
 * empty. `no message iteration`: no `message` or `fallback_message`
 * entry. `count missing`: that entry lacks one of its four counts.
 * `malformed iteration`: an entry that is not an object sits after the
 * last model call, so that call may not be the last one.
 */
export type ClaudeContextGap =
  | 'no iterations'
  | 'no message iteration'
  | 'count missing'
  | 'malformed iteration'

export type ClaudeContext =
  | { kind: 'known'; used: number }
  | { kind: 'gap'; gap: ClaudeContextGap }

const isModelCall = (entry: { type?: string | undefined }): boolean =>
  entry.type === 'message' || entry.type === 'fallback_message'

/**
 * Context occupancy is the last real model call: the last iteration
 * whose type is `message` or `fallback_message`, summing that entry's
 * input, cache read, cache creation, and output. A compaction or
 * advisor entry is never that call. A malformed entry after it means an
 * unreadable later call may exist, so the value is null rather than an
 * earlier, smaller one. Every null carries its reason. The top-level
 * token sum is left unused.
 */
const contextOf = (iterations: ParsedUsage['iterations']): ClaudeContext => {
  if (
    iterations === undefined ||
    iterations === null ||
    iterations.length === 0
  ) {
    return { kind: 'gap', gap: 'no iterations' }
  }
  const lastCall = iterations.findLastIndex(isModelCall)
  const lastMalformed = iterations.findLastIndex(entry => entry.malformed)
  if (lastMalformed > lastCall) {
    return { kind: 'gap', gap: 'malformed iteration' }
  }
  const last = iterations[lastCall]
  if (last === undefined) {
    return { kind: 'gap', gap: 'no message iteration' }
  }
  const used = sumOrNull(
    last.input_tokens,
    last.cache_read_input_tokens,
    last.cache_creation_input_tokens,
    last.output_tokens
  )
  if (used === null) return { kind: 'gap', gap: 'count missing' }
  return { kind: 'known', used }
}

export type ClaudeTurnUsageValues = {
  tokens: UsageTokens
  /**
   * Last `message` or `fallback_message` iteration, or the gap that
   * says why occupancy is unknown.
   */
  context: ClaudeContext
  /**
   * Broken identity clauses from `checkTokenIdentity`. Empty when
   * every checked clause holds. A clause whose counts are null is
   * skipped, not broken.
   */
  clauses: readonly TokenIdentityClause[]
  /**
   * A main-loop count was present and malformed. It stays null in
   * `tokens`, and the result is reported as `result.usage: unreadable`.
   */
  unreadable: boolean
  /**
   * Expected main-loop keys absent from the object, in
   * `mainLoopCountKeys` order. Empty when every key is present.
   * A non-empty list is one `result.usage: missing <key>, <key>`.
   */
  missing: readonly ClaudeMainLoopCountKey[]
}

/**
 * The one Claude-usage-to-Hyper-tokens step. Claude's `input_tokens`
 * leaves out cache reads and writes; Hyper's `input` includes both, as
 * its price table expects. `cacheCreationExtended` is the 1-hour write
 * tier, omitted when Claude did not report it, and never clamped: a
 * count above `cacheCreation` stays and breaks a clause. `reasoning` is
 * `output_tokens_details.thinking_tokens`, a part of `output`. The
 * tokens are the vendor numbers, except `checkTokenIdentity` nulls
 * `reasoning` when, and only when, it exceeds `output`.
 */
const tokensOfCounts = (counts: ParsedUsage): TokenIdentity => {
  const details = counts.output_tokens_details
  const extended = counts.cache_creation?.ephemeral_1h_input_tokens
  const input = promptTokens(
    counts.input_tokens,
    counts.cache_read_input_tokens,
    counts.cache_creation_input_tokens
  )
  return checkTokenIdentity({
    input,
    cachedRead: counts.cache_read_input_tokens,
    cacheCreation: counts.cache_creation_input_tokens,
    ...(extended === undefined ? {} : { cacheCreationExtended: extended }),
    output: counts.output_tokens,
    reasoning:
      details === undefined || details === null
        ? null
        : details.thinking_tokens,
    // Claude sends no total, so it is the vendor's own counts added: the
    // input side (uncached, cache read, cache write) plus the output side,
    // which already includes reasoning. Null exactly when `input` or
    // `output` is. Known limit: `result.usage` excludes subagent and
    // auxiliary calls, so this total is not the whole bill.
    total: sumOrNull(input, counts.output_tokens)
  })
}

/**
 * How a main-loop count the usage object leaves out reads. `unknown`:
 * null, as a live `result.usage` reads it (the turn names it in
 * `missing`). `zero`: 0, as a transcript line reads it, because Claude
 * Code writes a request's usage without the counts it has none of.
 */
export type ClaudeAbsentCount = 'unknown' | 'zero'

const absentAsZero: Readonly<Record<ClaudeMainLoopCountKey, 0>> = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0
}

/**
 * One request's tokens, through the same step a live turn uses, so a
 * request Hyper counted live counts the same when it is read back from
 * Claude Code's transcripts. A count present but null or malformed is
 * null in `tokens`; `clauses` names every broken identity clause.
 */
const requestTokens = (
  usage: Readonly<Record<string, unknown>>,
  absent: ClaudeAbsentCount
): TokenIdentity =>
  tokensOfCounts(
    usageSchema.parse(absent === 'zero' ? { ...absentAsZero, ...usage } : usage)
  )

/**
 * Why a result has no usage.
 *
 * `absent`: `usage` is missing or not an object.
 * `zeroed`: the mapped counts are empty, so this turn emits no usage
 * event. `missing` names expected keys the object omitted. Empty when
 * every key is present — the payload Claude writes for a crash, a Stop,
 * or a local command, four fields each 0 or null — and that turn is
 * silent. Otherwise the caller logs `result.usage: missing <key>, <key>`.
 * `no expected fields`: the object has none of `input_tokens`,
 * `output_tokens`, `cache_read_input_tokens`, and
 * `cache_creation_input_tokens`. No usage event; the caller logs
 * `result.usage: no expected fields`.
 * `unreadable`: a count is present but not a non-negative integer, and
 * the mapped usage is empty. A partly unreadable bag is `usage`, with
 * that count null.
 */
export type ClaudeUsageGap =
  | 'zeroed'
  | 'absent'
  | 'unreadable'
  | 'no expected fields'

export type ClaudeTurnUsage =
  | ({ kind: 'usage' } & ClaudeTurnUsageValues)
  | {
      kind: 'gap'
      gap: 'zeroed'
      missing: readonly ClaudeMainLoopCountKey[]
    }
  | { kind: 'gap'; gap: Exclude<ClaudeUsageGap, 'zeroed'> }

/**
 * One result's main-loop usage. Claude's per-turn tokens and cost are
 * the main agent loop only. Subagent, helper, and auxiliary model calls
 * are not included, because the SDK's per-turn `result.usage` excludes
 * them, and the cumulative `modelUsage` is not used.
 *
 * `usage` is this turn only. `total_cost_usd` is cumulative for the
 * conversation and is not read. A gap, with its reason, when the result
 * carries no usable usage (unparseable, malformed, drifted, or a zeroed
 * crash or Stop): that turn has no usage, which the summary counts as a
 * turn without usage rather than as a turn of unknown counts. A partial
 * object carries `missing` on the usage result and on the zeroed gap.
 * `cacheCreationExtended` is the 1-hour write tier and is omitted when
 * Claude did not report it.
 *
 * The tokens are the vendor numbers, except `checkTokenIdentity` nulls
 * `reasoning` when, and only when, it exceeds `output`. `clauses` names
 * every broken clause, for one `diagnostic.unmapped`.
 */
const claudeTurnUsage = (usage: unknown): ClaudeTurnUsage => {
  const raw = rawUsageSchema.safeParse(usage)
  if (!raw.success) return { kind: 'gap', gap: 'absent' }
  if (noExpectedFields(raw.data)) {
    return { kind: 'gap', gap: 'no expected fields' }
  }
  const unreadable = unreadableCount(raw.data)
  const counts = usageSchema.parse(raw.data)
  const checked = tokensOfCounts(counts)
  // Empty mapped usage emits no event. A malformed count in an otherwise
  // empty bag is `unreadable`. A partial object names the keys it
  // omitted. A complete bag whose expected fields are present and each
  // 0 or null stays silent.
  const missing = missingCountKeys(raw.data)
  // Claude sends no cost of its own; Hyper's estimate is derived from these
  // tokens, so emptiness is decided on the tokens alone.
  if (isUsageEmpty({ tokens: checked.tokens, cost: null })) {
    if (unreadable) return { kind: 'gap', gap: 'unreadable' }
    return { kind: 'gap', gap: 'zeroed', missing }
  }
  return {
    kind: 'usage',
    tokens: checked.tokens,
    context: contextOf(counts.iterations),
    clauses: checked.clauses,
    unreadable,
    missing
  }
}

const contextWindowSchema = z.object({
  contextWindow: z.number().int().nonnegative().optional().catch(undefined)
})

const modelUsageSchema = z.record(
  z.string(),
  contextWindowSchema.catch({ contextWindow: undefined })
)

/** `modelUsage[model].contextWindow`, or null when that model reports none. */
const contextWindowOf = (
  modelUsage: SDKResultMessage['modelUsage'],
  model: string | null
): number | null => {
  if (model === null || model.length === 0) return null
  const parsed = modelUsageSchema.safeParse(modelUsage)
  if (!parsed.success) return null
  const entry = parsed.data[model]
  if (entry === undefined || entry.contextWindow === undefined) return null
  return entry.contextWindow
}

/**
 * The model names `modelUsage` reports, for the diagnostic when the
 * answering model has no context window there. Empty when it is not an
 * object.
 */
const modelUsageKeys = (modelUsage: unknown): readonly string[] => {
  const parsed = modelUsageSchema.safeParse(modelUsage)
  if (!parsed.success) return []
  return Object.keys(parsed.data)
}

export const ClaudeUsage = {
  ofTurn: claudeTurnUsage,
  ofRequest: requestTokens,
  contextWindow: contextWindowOf,
  modelUsageKeys
}
