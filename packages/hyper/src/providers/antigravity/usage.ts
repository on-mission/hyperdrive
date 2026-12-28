import { unique } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import {
  isUsageEmpty,
  type SessionEventInput,
  type UsageTokens,
  type usageContextSchema
} from '../../events/schema.js'
import { estimateCostUsd } from '../../usage/prices.js'
import {
  addTokens,
  checkTokenIdentity,
  emptyTokens
} from '../../usage/tokens.js'
import { antigravityPrices, antigravityRateModel } from './prices.js'

/**
 * One vendor token count. Anything but a nonnegative safe integer means
 * unreported: it is null on its own, never coerced, and never fails the
 * read of the fields beside it.
 */
export const tokenCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .nullish()
  .catch(null)

const promptUsageSchema = z.object({
  inputTokens: tokenCountSchema,
  cachedReadTokens: tokenCountSchema,
  cachedWriteTokens: tokenCountSchema,
  outputTokens: tokenCountSchema,
  thoughtTokens: tokenCountSchema,
  totalTokens: tokenCountSchema
})

// A missing or malformed `usage` reads as every count unreported.
const promptResultSchema = z
  .object({ usage: promptUsageSchema.nullish().catch(null) })
  .catch({ usage: null })

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const finiteUsd = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null

const readAcpCostUsd = (value: unknown): number | null => {
  const direct = finiteUsd(value)
  if (direct !== null) return direct
  if (!isRecord(value)) return null
  const amount = finiteUsd(value['amount'])
  const currency = value['currency']
  if (
    amount !== null &&
    typeof currency === 'string' &&
    currency.toUpperCase() === 'USD'
  ) {
    return amount
  }
  return null
}

/**
 * Per-prompt vendor-reported USD cost from a `session/prompt` response, if
 * `agy` includes one on `result.usage` or `result`.
 *
 * ACP's `session/update` `usage_update.cost` is session-cumulative per the
 * ACP schema and is intentionally never read here as a per-turn cost.
 */
const promptVendorCostUsd = (result: JsonValue | null): number | null => {
  if (!isRecord(result)) return null
  const usage = isRecord(result['usage']) ? result['usage'] : null
  return (
    readAcpCostUsd(usage?.['costUsd']) ??
    readAcpCostUsd(usage?.['cost']) ??
    readAcpCostUsd(result['costUsd']) ??
    readAcpCostUsd(result['cost'])
  )
}

type PromptCost = {
  usd: number
  source: 'vendor' | 'estimate'
}

const pricePrompt = (input: {
  model: string
  tokens: UsageTokens
  vendorCostUsd: number | null
}): PromptCost | null => {
  if (input.vendorCostUsd !== null) {
    return { usd: input.vendorCostUsd, source: 'vendor' }
  }
  const estimate = estimateCostUsd({
    prices: antigravityPrices.rows,
    model: antigravityRateModel(input.model),
    tokens: input.tokens
  })
  if (estimate === null || !Number.isFinite(estimate) || estimate < 0) {
    return null
  }
  return { usd: estimate, source: 'estimate' }
}

const turnCostOf = (
  costs: readonly (PromptCost | null)[]
): PromptCost | null => {
  if (costs.length === 0) return null
  if (costs.some(cost => cost === null)) return null
  const valid = costs.filter((cost): cost is PromptCost => cost !== null)
  return {
    usd: valid.reduce((sum, cost) => sum + cost.usd, 0),
    source: valid.every(cost => cost.source === 'vendor')
      ? 'vendor'
      : 'estimate'
  }
}

/**
 * One `session/prompt` result's `usage` as Hyper tokens. Counts stay null
 * when agy omitted them or the arithmetic below cannot be confirmed.
 *
 * agy excludes cache reads and writes from `inputTokens` in all observed
 * prompts, and reports `thoughtTokens` either on top of `outputTokens` or
 * inside it. Input, output, and reasoning are normalized only when
 * `totalTokens` confirms which relationship this result has.
 */
const promptTokens = (result: JsonValue | null): UsageTokens => {
  const usage = promptResultSchema.parse(result).usage
  const uncachedInput = usage?.inputTokens ?? null
  const cachedRead = usage?.cachedReadTokens ?? null
  const cacheCreation = usage?.cachedWriteTokens ?? null
  const vendorOutput = usage?.outputTokens ?? null
  const thought = usage?.thoughtTokens ?? null
  const total = usage?.totalTokens ?? null
  const input =
    uncachedInput !== null && cachedRead !== null && cacheCreation !== null
      ? uncachedInput + cachedRead + cacheCreation
      : null
  const additiveThought =
    input !== null &&
    vendorOutput !== null &&
    thought !== null &&
    total !== null &&
    total === input + vendorOutput + thought
  const subsetThought =
    input !== null &&
    vendorOutput !== null &&
    total !== null &&
    total === input + vendorOutput
  return {
    input: additiveThought || subsetThought ? input : null,
    cachedRead,
    cacheCreation,
    output:
      additiveThought && vendorOutput !== null && thought !== null
        ? vendorOutput + thought
        : subsetThought
          ? vendorOutput
          : null,
    reasoning: additiveThought || subsetThought ? thought : null,
    total
  }
}

type PromptUsageInput = {
  envelope: { sessionId: string; turnId: string }
  model: string
  /** The result of every prompt the turn answered, each its own count. */
  results: readonly (JsonValue | null)[]
  /** The turn's last `usage_update`: occupancy and window size. */
  context: z.infer<typeof usageContextSchema>
}

/**
 * This turn's usage events. When `agy` reports a per-prompt USD cost on a
 * `session/prompt` result, Hyper emits it with `source: 'vendor'`; otherwise
 * Hyper falls back to `antigravityPrices` (`source: 'estimate'`). Unknown
 * models remain unpriced (`cost: null`). The tokens are every prompt's
 * mapped numbers added up, except `checkTokenIdentity` nulls a prompt's
 * `reasoning` when it exceeds its `output`; broken clauses add one
 * `diagnostic.unmapped` naming them. A turn with empty tokens and no cost
 * emits no usage, whatever a `usage_update` reported: the shared producer rule.
 */
export const promptUsageEvents = (
  input: PromptUsageInput
): SessionEventInput[] => {
  const prompts = input.results.map(result => {
    const checked = checkTokenIdentity(promptTokens(result))
    const vendorCostUsd = promptVendorCostUsd(result)
    const empty = isUsageEmpty({
      tokens: checked.tokens,
      cost: vendorCostUsd === null ? null : { usd: vendorCostUsd }
    })
    return {
      checked,
      empty,
      cost: empty
        ? null
        : pricePrompt({
            model: input.model,
            tokens: checked.tokens,
            vendorCostUsd
          })
    }
  })
  const tokens = prompts.reduce(
    (sum, prompt) => addTokens(sum, prompt.checked.tokens),
    emptyTokens()
  )
  const cost = turnCostOf(
    prompts.filter(prompt => !prompt.empty).map(prompt => prompt.cost)
  )
  const clauses = unique(prompts.flatMap(prompt => prompt.checked.clauses))
  const diagnostic: SessionEventInput[] =
    clauses.length === 0
      ? []
      : [
          {
            ...input.envelope,
            type: 'diagnostic.unmapped',
            method: `session/prompt.usage: ${clauses.join('; ')}`
          }
        ]
  if (isUsageEmpty({ tokens, cost })) return diagnostic
  const usage: SessionEventInput = {
    ...input.envelope,
    type: 'usage',
    model: input.model,
    tokens,
    cost,
    context: input.context
  }
  return [usage, ...diagnostic]
}
