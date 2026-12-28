import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import {
  isUsageEmpty,
  type SessionEventInput,
  type UsageTokens
} from '../../events/schema.js'
import {
  addTokens,
  checkTokenIdentity,
  type TokenIdentityClause
} from '../../usage/tokens.js'

/**
 * One `turn_completed.usage`. Counts stay null when grok omitted them.
 * A present 0 stays 0. `modelUsage` repeats this object's totals under
 * grok's internal model name, so it is not added. Whether a helper's
 * own `turn_completed` is already inside the parent's object is decided
 * by arrival order in the fold. These numbers are not rewritten. The
 * selectable id (`grok-4.7`) is the session's model, recorded elsewhere.
 */
export type GrokTurnUsage = {
  tokens: UsageTokens
  costUsd: number | null
  /** Broken identity clauses. Empty when every checked clause holds. */
  clauses: readonly TokenIdentityClause[]
  /** True when `costUsdTicks` was present and not a usable tick count. */
  costUnreadable: boolean
}

const countSchema = z.number().int().nonnegative()

// Anything other than a nonnegative integer is null. One bad field does
// not fail the object, and keys this schema does not name are ignored.
const countField = countSchema.nullable().catch(null)

// Grok's `costUsdTicks` is an integer in 1e10 ticks of a dollar. Dividing
// by 10_000_000_000 is that scale. It is not an estimate. A tick count
// that is not a safe integer is unreadable, not rounded.
const TICKS_PER_DOLLAR = 10_000_000_000

const usableTicks = (value: unknown): number | null => {
  if (typeof value !== 'number') return null
  if (!Number.isSafeInteger(value) || value < 0) return null
  return value
}

// Missing and JSON null are "no cost". Any other unusable value was
// present and is reported; the dollar figure stays null.
const readCost = (
  value: unknown
): { usd: number | null; unreadable: boolean } => {
  if (value === undefined || value === null) {
    return { usd: null, unreadable: false }
  }
  const ticks = usableTicks(value)
  if (ticks === null) return { usd: null, unreadable: true }
  return { usd: ticks / TICKS_PER_DOLLAR, unreadable: false }
}

const turnUsageSchema = z
  .object({
    inputTokens: countField,
    cachedReadTokens: countField,
    cacheCreationTokens: countField,
    outputTokens: countField,
    reasoningTokens: countField,
    totalTokens: countField,
    costUsdTicks: z.unknown().optional()
  })
  .transform(value => ({
    input: value.inputTokens,
    cachedRead: value.cachedReadTokens,
    cacheCreation: value.cacheCreationTokens,
    output: value.outputTokens,
    reasoning: value.reasoningTokens,
    total: value.totalTokens,
    cost: readCost(value.costUsdTicks)
  }))

/**
 * Vendor usage, or null when the turn has nothing to report: every token
 * count is null or 0, there is no cost, and no diagnostic. A non-zero
 * cost with empty tokens is kept. Identity may null `reasoning`; the
 * vendor cost and the clause diagnostic stay. A present `costUsdTicks`
 * that is not a safe nonnegative integer sets `costUnreadable`.
 */
export const parseTurnUsage = (
  value: JsonValue | undefined
): GrokTurnUsage | null => {
  const parsed = turnUsageSchema.safeParse(value)
  if (!parsed.success) return null
  const { input, cachedRead, cacheCreation, output, reasoning, total, cost } =
    parsed.data
  const checked = checkTokenIdentity({
    input,
    cachedRead,
    cacheCreation,
    output,
    reasoning,
    total
  })
  const reported = cost.usd === null ? null : { usd: cost.usd }
  const empty = isUsageEmpty({ tokens: checked.tokens, cost: reported })
  if (empty && !cost.unreadable && checked.clauses.length === 0) return null
  return {
    tokens: checked.tokens,
    costUsd: cost.usd,
    clauses: checked.clauses,
    costUnreadable: cost.unreadable
  }
}

/**
 * Two Grok usages as one: a late helper's own `turn_completed` and the
 * wake-up turn it caused. Grok already adds a helper into the parent's
 * total when the parent waits for it; this is the same sum for a helper
 * that ended after its parent's turn. Counts add as `addTokens` does, a
 * null side adding nothing, and so does the cost.
 */
export const addTurnUsage = (
  current: GrokTurnUsage,
  next: GrokTurnUsage
): GrokTurnUsage => ({
  tokens: addTokens(current.tokens, next.tokens),
  costUsd:
    current.costUsd === null
      ? next.costUsd
      : next.costUsd === null
        ? current.costUsd
        : current.costUsd + next.costUsd,
  clauses: [...new Set([...current.clauses, ...next.clauses])],
  costUnreadable: current.costUnreadable || next.costUnreadable
})

type UsageEventInput = {
  sessionId: string
  helperId?: string
  promptId: string
  model: string | null
  limit: number | null
  vendor: GrokTurnUsage
  contextUsed: number | null
}

const usageEnvelope = (
  input: UsageEventInput
): { sessionId: string; turnId: string; helperId?: string } => ({
  sessionId: input.sessionId,
  turnId: input.promptId,
  ...(input.helperId !== undefined ? { helperId: input.helperId } : {})
})

/**
 * The vendor's numbers, unchanged except `reasoning`, which
 * `checkTokenIdentity` nulls only when it exceeds `output`. A broken
 * identity still emits those numbers and the vendor cost, plus a
 * `diagnostic.unmapped` that names the clauses. The numbers are never
 * repaired. An unusable `costUsdTicks` adds `costUsdTicks unreadable`
 * to that diagnostic. An empty turn emits the diagnostic only.
 */
type UsageEvent = Extract<
  SessionEventInput,
  { type: 'usage' | 'diagnostic.unmapped' }
>

export const grokUsageEvents = (input: UsageEventInput): UsageEvent[] => {
  const envelope = usageEnvelope(input)
  const { vendor } = input
  const cost: { usd: number; source: 'vendor' } | null =
    vendor.costUsd === null ? null : { usd: vendor.costUsd, source: 'vendor' }
  const costNote = vendor.costUnreadable ? 'costUsdTicks unreadable' : null
  const notes = [...vendor.clauses, ...(costNote === null ? [] : [costNote])]
  const diagnostic: UsageEvent[] =
    notes.length === 0
      ? []
      : [
          {
            ...envelope,
            type: 'diagnostic.unmapped',
            method: `turn_completed.usage: ${notes.join('; ')}`
          }
        ]
  if (isUsageEmpty({ tokens: vendor.tokens, cost })) return diagnostic
  const usage: UsageEvent = {
    ...envelope,
    type: 'usage',
    model: input.model,
    tokens: vendor.tokens,
    cost,
    context: { used: input.contextUsed, limit: input.limit }
  }
  return [usage, ...diagnostic]
}

/**
 * Last model call's size: the `session/prompt` result's
 * `_meta.totalTokens`. Not a `turn_completed` total. A non-integer does
 * not fail the turn.
 */
export const readContextUsed = (
  value: JsonValue | undefined
): number | null => {
  const parsed = countSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
