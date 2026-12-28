import {
  hyperPriceTable,
  type PriceRow,
  type PriceTable,
  rates,
  type TokenRates
} from '../../usage/prices.js'

const geminiPricing = 'https://ai.google.dev/gemini-api/docs/pricing'

const gemini = (
  base: TokenRates,
  longContext?: PriceRow['longContext']
): PriceRow => ({
  ...base,
  ...(longContext === undefined ? {} : { longContext }),
  source: geminiPricing
})

/**
 * Gemini API token rates in USD per million tokens.
 *
 * Antigravity reports `inputTokens` excluding `cachedReadTokens` and
 * `cachedWriteTokens`, so Hyper's normalized `input` is
 * `uncachedInput + cachedRead + cacheCreation`. Because `estimateCostUsd`
 * computes `uncached = input - cachedRead - cacheCreation`, `cacheWrite` is
 * set to the standard `input` rate so cache-write tokens are billed at 1.0x
 * input rather than dropped (`null`) or treated as free (`0`).
 */
const rows: Readonly<Record<string, PriceRow>> = {
  'gemini-4-carbon': gemini(rates(4, 0.2, 4, null, 20)),
  'gemini-4-argon': gemini(rates(4, 0.2, 4, null, 20)),
  'gemini-4-neon': gemini(rates(3, 0.15, 3, null, 15)),
  'gemini-4-hydrogen': gemini(rates(1.5, 0.075, 1.5, null, 7.5)),
  // Introductory rates active through 2026-12-31.
  'gemini-3.8-flash': gemini(rates(0.75, 0.075, 0.75, null, 3.75)),
  'gemini-3.7-flash': gemini(rates(0.75, 0.075, 0.75, null, 3.75)),
  'gemini-3.6-flash': gemini(rates(0.75, 0.075, 0.75, null, 3.75)),
  'gemini-3.5-flash': gemini(rates(0.5, 0.05, 0.5, null, 3)),
  'gemini-3-flash-preview': gemini(rates(0.5, 0.05, 0.5, null, 3)),
  'gemini-3.1-flash-lite': gemini(rates(0.25, 0.025, 0.25, null, 1.5)),
  'gemini-3.1-pro': gemini(rates(2, 0.2, 2, null, 12), {
    ...rates(4, 0.4, 4, null, 18),
    threshold: 200_000
  }),
  'gemini-2.5-pro': gemini(rates(1.25, 0.125, 1.25, null, 10), {
    ...rates(2.5, 0.25, 2.5, null, 15),
    threshold: 200_000
  }),
  'gemini-2.5-flash': gemini(rates(0.3, 0.03, 0.3, null, 2.5)),
  'gemini-2.5-flash-lite': gemini(rates(0.1, 0.01, 0.1, null, 0.4))
}

export const antigravityPrices: PriceTable = {
  source: hyperPriceTable,
  asOf: '2026-12-14',
  rows
}

const effortOrRoutingSuffix =
  /-(?:extra-low|low|medium|high|xhigh|tiered|control|thinking|agent|orchestrator|trial|n|r)$/u

const rateAliases: Readonly<Record<string, string>> = {
  'gemini-3.7-flash-safety-le': 'gemini-3.7-flash',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-g1-pro': 'gemini-4-argon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-3-flash': 'gemini-3-flash-preview'
}

/**
 * Map an Antigravity vendor model ID (with effort or routing suffixes) to
 * its base pricing-table key without mutating the displayed model ID.
 * Unknown or non-Gemini IDs remain unmapped so `estimateCostUsd` returns null.
 */
export const antigravityRateModel = (model: string): string => {
  if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/u.test(model)) {
    return 'gemini-3.5-flash'
  }
  if (Object.hasOwn(rateAliases, model)) {
    return rateAliases[model] ?? model
  }
  const base = model.replace(effortOrRoutingSuffix, '')
  return Object.hasOwn(rateAliases, base) ? (rateAliases[base] ?? base) : base
}
