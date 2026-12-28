import { pick } from 'radash'
import { z } from 'zod'
import type { UsageTokens } from '../events/schema.js'

/** The speed a vendor billed a request at: fast mode costs more. */
export const historySpeedSchema = z.enum(['standard', 'fast', 'ultrafast'])

export type HistorySpeed = z.infer<typeof historySpeedSchema>

/**
 * USD per million tokens. `cacheWrite` is null when that vendor does not
 * charge a standard-tier write. `cacheWriteExtended` is null when the
 * official page does not print a longer-tier write rate.
 */
export type TokenRates = {
  input: number
  cachedInput: number
  cacheWrite: number | null
  cacheWriteExtended: number | null
  output: number
}

export type LongContext = TokenRates & {
  /**
   * The higher rates apply to the whole request when that request's
   * `input` (cached tokens included) is strictly above this. The cut is per
   * request, so callers pass one request's tokens (see `estimateCostUsd`).
   */
  threshold: number
}

export type PriceRow = TokenRates & {
  /** The vendor's official pricing page this row was read from. */
  source: string
  longContext?: LongContext
  /**
   * Fast mode as a multiple of every rate above, long-context band and
   * cache rates included. Absent: the model has no fast price, and a
   * fast request is not priced.
   */
  fastMultiplier?: number
}

/**
 * One provider's prices. Each table ages on its own: `asOf` is when its
 * rows were read, and `source` says who keeps them, so a usage report can
 * say where each provider's costs come from.
 */
export type PriceTable = {
  /** Who keeps these rates: `hyper-price-table` for Hyper's own tables. */
  source: string
  /**
   * Calendar date the official price pages were read, `YYYY-MM-DD`. Rows
   * older than a vendor's current page are wrong; an unknown model stays
   * unpriced rather than keeping a stale guess.
   */
  asOf: string
  rows: Readonly<Record<string, PriceRow>>
}

/** The `source` of the price tables Hyper ships with its own providers. */
export const hyperPriceTable = 'hyper-price-table'

export const rates = (
  input: number,
  cachedInput: number,
  cacheWrite: number | null,
  cacheWriteExtended: number | null,
  output: number
): TokenRates => ({
  input,
  cachedInput,
  cacheWrite,
  cacheWriteExtended,
  output
})

const rateKeys: (keyof TokenRates)[] = [
  'input',
  'cachedInput',
  'cacheWrite',
  'cacheWriteExtended',
  'output'
]

/** The long-context rates when this request's prompt is above the cut, else the short rates. */
const ratesFor = (row: PriceRow, prompt: number): TokenRates => {
  const long = row.longContext
  return pick(
    long !== undefined && prompt > long.threshold ? long : row,
    rateKeys
  )
}

/** Every rate times `by`. A null rate stays null. */
const scaled = (priced: TokenRates, by: number): TokenRates => ({
  input: priced.input * by,
  cachedInput: priced.cachedInput * by,
  cacheWrite: priced.cacheWrite === null ? null : priced.cacheWrite * by,
  cacheWriteExtended:
    priced.cacheWriteExtended === null ? null : priced.cacheWriteExtended * by,
  output: priced.output * by
})

/** Micro-USD per million tokens, rounded so a published cent is exact. */
const microPerMillion = (usdPerMillion: number): number =>
  Math.round(usdPerMillion * 1_000_000)

const microFor = (tokens: number, usdPerMillion: number): number =>
  Math.round((tokens * microPerMillion(usdPerMillion)) / 1_000_000)

/**
 * Cache-creation tokens to price when the tier split is unknown. Null
 * means the row cannot price this request: a write rate with no count,
 * or a count the row does not price. Null or zero against a row with no
 * write rate is "not applicable".
 */
const creationTokens = (
  priced: TokenRates,
  cacheCreation: number | null
): number | null => {
  if (priced.cacheWrite === null) {
    if (cacheCreation === null || cacheCreation === 0) return 0
    return null
  }
  return cacheCreation
}

const microAt = (
  tokens: number,
  usdPerMillion: number | null
): number | null => {
  if (tokens === 0) return 0
  if (usdPerMillion === null) return null
  return microFor(tokens, usdPerMillion)
}

/**
 * Micro-USD for cache writes, plus the creation count subtracted from
 * input. Null when the row cannot price the split.
 *
 * An omitted or null `cacheCreationExtended` prices all of
 * `cacheCreation` at `cacheWrite`. A longer-tier count above
 * `cacheCreation`, or above zero while that tier's rate is null, is
 * not priced.
 */
const pricedWrites = (
  priced: TokenRates,
  cacheCreation: number | null,
  cacheCreationExtended: number | null | undefined
): { creation: number; micro: number } | null => {
  const extended =
    cacheCreationExtended === undefined || cacheCreationExtended === null
      ? null
      : cacheCreationExtended
  if (extended === null) {
    const creation = creationTokens(priced, cacheCreation)
    if (creation === null) return null
    const micro = microAt(creation, priced.cacheWrite)
    if (micro === null) return null
    return { creation, micro }
  }
  if (cacheCreation === null || extended > cacheCreation) return null
  const standard = cacheCreation - extended
  const extendedMicro = microAt(extended, priced.cacheWriteExtended)
  const standardMicro = microAt(standard, priced.cacheWrite)
  if (extendedMicro === null || standardMicro === null) return null
  return { creation: cacheCreation, micro: extendedMicro + standardMicro }
}

/**
 * API-list cost in USD for one turn, or null when the model is not in
 * this table or a token the row needs is null.
 *
 * Only provider modules call this, and only when the vendor sends no
 * cost. Do not call it to fill a turn that sent no usage frame: that
 * turn is unknown, not an estimate.
 *
 * Uncached input is `input - cachedRead - cacheCreation`. A negative
 * split is not priced. `cacheCreationExtended` is priced at
 * `cacheWriteExtended` and the rest of `cacheCreation` at `cacheWrite`.
 * When the extended count is absent or null, the whole write is priced
 * at `cacheWrite`. Reasoning is inside `output` and is not added again.
 * Pass 0 when the vendor has no such bucket. A count the vendor did not
 * send stays null, and this returns null rather than guessing it.
 *
 * The long-context cut applies PER CALL: when the model has a
 * long-context band (the OpenAI rows, Claude Haiku 5.5), pass ONE
 * request's tokens, never a turn's sum, and add the results. Codex
 * prices each request this way. Rows without a band may be priced from a
 * turn's sum.
 *
 * Only the table's own entries are priced: a vendor model id such as
 * `constructor` or `toString` is unknown and returns null.
 */
export const estimateCostUsd = (input: {
  prices: Readonly<Record<string, PriceRow>>
  model: string
  tokens: UsageTokens
  /**
   * The vendor's speed for this request. `fast` prices at the row's fast
   * multiple, or not at all when the model has none. `ultrafast` is not
   * priced. Absent means standard.
   */
  speed?: HistorySpeed
}): number | null => totalOf(requestPricing(input))

type PricingInput = Parameters<typeof estimateCostUsd>[0]

/**
 * One request's rates and token split: the row's band for this request's
 * prompt, the fast multiple when it applies, and the cache writes at
 * their tiers. Null when the request cannot be priced.
 */
const requestPricing = (input: PricingInput) => {
  if (!Object.hasOwn(input.prices, input.model)) return null
  const row = input.prices[input.model]
  if (row === undefined) return null
  const prompt = input.tokens.input
  const cachedRead = input.tokens.cachedRead
  const output = input.tokens.output
  if (prompt === null || cachedRead === null || output === null) return null
  const speed = input.speed ?? 'standard'
  if (speed === 'ultrafast') return null
  if (speed === 'fast' && row.fastMultiplier === undefined) return null
  const standard = ratesFor(row, prompt)
  const priced =
    speed === 'fast' && row.fastMultiplier !== undefined
      ? scaled(standard, row.fastMultiplier)
      : standard
  const writes = pricedWrites(
    priced,
    input.tokens.cacheCreation,
    input.tokens.cacheCreationExtended
  )
  if (writes === null) return null
  const uncached = prompt - cachedRead - writes.creation
  if (uncached < 0) return null
  return { priced, writes, uncached, cachedRead, output }
}

/**
 * What caching cost and saved on one request, in USD. Caching is only on
 * input. `readPaid` is what the cache reads cost and `readFullPrice` what
 * the same tokens would have cost as normal input; `writePaid` is what
 * writing to the cache cost (each tier at its own rate) and
 * `writeFullPrice` what those tokens would have cost as normal input.
 * Null when the request cannot be priced, and when it wrote to the cache
 * with a null `cacheCreationExtended` (the vendor reports only the total,
 * as Codex does): never guessed.
 */
export type CacheCost = {
  readPaid: number
  readFullPrice: number
  writePaid: number
  writeFullPrice: number
}

export const cacheCostUsd = (input: PricingInput): CacheCost | null =>
  cacheOf(input, requestPricing(input))

/**
 * One request's cost and cache cost, from one pricing pass: what a
 * caller summing many requests uses.
 */
export const requestCostUsd = (
  input: PricingInput
): { costUsd: number | null; cache: CacheCost | null } => {
  const request = requestPricing(input)
  return { costUsd: totalOf(request), cache: cacheOf(input, request) }
}

type RequestPricing = ReturnType<typeof requestPricing>

const totalOf = (request: RequestPricing): number | null => {
  if (request === null) return null
  const { priced, writes, uncached, cachedRead, output } = request
  const micro =
    microFor(uncached, priced.input) +
    microFor(cachedRead, priced.cachedInput) +
    writes.micro +
    microFor(output, priced.output)
  return micro / 1_000_000
}

const cacheOf = (
  input: PricingInput,
  request: RequestPricing
): CacheCost | null => {
  if (request === null) return null
  const { tokens } = input
  // Null, not omitted: the vendor gave only the total write.
  const tierUnknown =
    (tokens.cacheCreation ?? 0) > 0 && tokens.cacheCreationExtended === null
  if (tierUnknown) return null
  const { priced, writes, cachedRead } = request
  return {
    readPaid: microFor(cachedRead, priced.cachedInput) / 1_000_000,
    readFullPrice: microFor(cachedRead, priced.input) / 1_000_000,
    writePaid: writes.micro / 1_000_000,
    writeFullPrice: microFor(writes.creation, priced.input) / 1_000_000
  }
}
