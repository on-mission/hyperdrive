import {
  hyperPriceTable,
  type PriceRow,
  type PriceTable,
  rates,
  type TokenRates
} from '../../usage/prices.js'

const claudePricing = 'https://platform.claude.com/docs/en/about-claude/pricing'

const claude = (
  base: TokenRates,
  extra: Pick<PriceRow, 'longContext' | 'fastMultiplier'> = {}
): PriceRow => ({
  ...base,
  ...extra,
  source: claudePricing
})

const rows: Readonly<Record<string, PriceRow>> = {
  // Fast mode is published for Opus 5.5 ($8/$40) and Fable 5.2
  // ($16/$80), twice standard, with caching multipliers on top.
  // Opus 5.6 and Sonnet 5.6 cost the same as 5.5; Opus 5.6 has no fast mode.
  'claude-opus-5-6': claude(rates(4, 0.2, 5, 8, 20)),
  'claude-opus-5-5': claude(rates(4, 0.2, 5, 8, 20), { fastMultiplier: 2 }),
  'claude-fable-5-2': claude(rates(8, 0.2, 10, 16, 40), {
    fastMultiplier: 2
  }),
  'claude-fable-5-1': claude(rates(10, 0.25, 12.5, 20, 50)),
  'claude-sonnet-5-6': claude(rates(2, 0.1, 2.5, 4, 10)),
  'claude-sonnet-5-5': claude(rates(2, 0.1, 2.5, 4, 10)),
  // Priced by prompt length: over 100,000 input tokens (cache reads and
  // writes included) the whole request pays the higher rates.
  'claude-haiku-5-5': claude(rates(0.1, 0.01, 0.125, 0.2, 0.5), {
    longContext: { ...rates(0.5, 0.05, 0.625, 1, 2.5), threshold: 100_000 }
  }),
  'claude-haiku-4-5': claude(rates(1, 0.1, 1.25, 2, 5)),
  // The dated id Claude Code logs for Haiku 4.5.
  'claude-haiku-4-5-20251001': claude(rates(1, 0.1, 1.25, 2, 5))
}

export const claudePrices: PriceTable = {
  source: hyperPriceTable,
  asOf: '2026-12-31',
  rows
}
