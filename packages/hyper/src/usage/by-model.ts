import type { UsageModelShare, UsageTokens } from '../events/schema.js'
import { addTokens, emptyTokens, sameTokens } from './tokens.js'

/**
 * One model's running total for a turn: the tokens of every request
 * that model served, and their summed price. `costUsd` is null once
 * any of those requests had no price.
 */
export type ModelTotal = {
  readonly model: string
  readonly tokens: UsageTokens
  readonly costUsd: number | null
}

/** The turn's emitted `cost`: its dollars and their source, or null. */
export type UsageCost = UsageModelShare['cost']

/**
 * Add one request to a turn's per-model totals. A model already listed
 * is summed in place; a new model is appended. The list grows with the
 * number of models, not the number of requests.
 */
export const addModelTotal = (
  totals: readonly ModelTotal[],
  request: ModelTotal
): readonly ModelTotal[] => {
  if (!totals.some(total => total.model === request.model)) {
    return [...totals, request]
  }
  return totals.map(total =>
    total.model === request.model
      ? {
          model: total.model,
          tokens: addTokens(total.tokens, request.tokens),
          costUsd:
            total.costUsd === null || request.costUsd === null
              ? null
              : total.costUsd + request.costUsd
        }
      : total
  )
}

/**
 * `byModel` for one turn, or why it is omitted.
 *
 * Filled only when the totals name more than one model. Token counts
 * are integers and must sum exactly to the turn. Cost must sum to the
 * turn's cost when that cost is a number. A null turn cost publishes
 * null share costs: a partial price would not sum to the turn.
 *
 * `unnamed-model`: a total has a blank model, which the event schema
 * cannot carry, so no entry can name it.
 *
 * `mismatch`: the totals do not sum to the turn. The totals and the
 * turn are folded from the same requests, so this is a guard against
 * the two folds drifting apart, not a detector of a dropped request.
 * Per-model dollar sums can differ from the sequential sum by float
 * dust; a gap within `1e-6` USD is that dust.
 */
export type ModelBreakdown =
  | { status: 'omit' }
  | { status: 'unnamed-model' }
  | { status: 'mismatch' }
  | { status: 'ready'; entries: UsageModelShare[] }

const sameUsd = (left: number, right: number): boolean =>
  Math.abs(left - right) <= 1e-6

const summedTokens = (totals: readonly ModelTotal[]): UsageTokens =>
  totals.reduce((sum, total) => addTokens(sum, total.tokens), emptyTokens())

const summedCost = (totals: readonly ModelTotal[]): number | null =>
  totals.reduce<number | null>((sum, total) => {
    if (sum === null || total.costUsd === null) return null
    return sum + total.costUsd
  }, 0)

const shareCost = (
  usd: number | null,
  turnCost: UsageCost
): UsageModelShare['cost'] => {
  if (turnCost === null || usd === null) return null
  return { usd, source: turnCost.source }
}

/**
 * The verdict for a turn's `tokens` and emitted `cost` against its
 * per-model totals, one per model as `addModelTotal` keeps them. Every
 * share cost carries the turn cost's `source`.
 */
export const modelBreakdown = (input: {
  tokens: UsageTokens
  cost: UsageCost
  models: readonly ModelTotal[]
}): ModelBreakdown => {
  const models = input.models
  if (models.length < 2) return { status: 'omit' }
  if (models.some(total => total.model.trim().length === 0)) {
    return { status: 'unnamed-model' }
  }
  if (!sameTokens(summedTokens(models), input.tokens)) {
    return { status: 'mismatch' }
  }
  if (input.cost !== null) {
    const cost = summedCost(models)
    if (cost === null || !sameUsd(cost, input.cost.usd)) {
      return { status: 'mismatch' }
    }
  }
  return {
    status: 'ready',
    entries: models.map(total => ({
      model: total.model,
      tokens: total.tokens,
      cost: shareCost(total.costUsd, input.cost)
    }))
  }
}
