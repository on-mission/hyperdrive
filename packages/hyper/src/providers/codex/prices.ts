import {
  hyperPriceTable,
  type PriceRow,
  type PriceTable,
  rates,
  type TokenRates
} from '../../usage/prices.js'

const openaiPricing = 'https://developers.openai.com/api/docs/pricing'

const openAi = (base: TokenRates, long: TokenRates): PriceRow => ({
  ...base,
  source: openaiPricing,
  longContext: { ...long, threshold: 272_000 },
  // The Fast table lists every one of these models at twice each rate.
  fastMultiplier: 2
})

const rows: Readonly<Record<string, PriceRow>> = {
  'gpt-6.2-astra': openAi(
    rates(8, 0.4, 10, 20, 40),
    rates(16, 0.8, 20, 40, 60)
  ),
  'gpt-6.2-sol': openAi(rates(2, 0.1, 2.5, 5, 10), rates(4, 0.2, 5, 10, 15)),
  'gpt-6-astra': openAi(rates(10, 1, 12.5, 25, 50), rates(20, 2, 25, 50, 75)),
  'gpt-6.1-sol': openAi(rates(2, 0.1, 2.5, 5, 10), rates(4, 0.2, 5, 10, 15)),
  'gpt-6-sol': openAi(rates(2, 0.2, 2.5, 5, 10), rates(4, 0.4, 5, 10, 15)),
  'gpt-5.6-sol': openAi(
    rates(5, 0.5, 6.25, 12.5, 30),
    rates(10, 1, 12.5, 25, 45)
  ),
  'gpt-6.1-terra': openAi(
    rates(1, 0.05, 1.25, 2.5, 5),
    rates(2, 0.1, 2.5, 5, 7.5)
  ),
  'gpt-5.6-terra': openAi(rates(2, 0.2, 2.5, 5, 12), rates(4, 0.4, 5, 10, 18)),
  'gpt-6-luna': openAi(
    rates(0.1, 0.01, 0.125, 0.25, 0.5),
    rates(0.2, 0.02, 0.25, 0.5, 0.75)
  ),
  'gpt-5.6-luna': openAi(
    rates(0.2, 0.02, 0.25, 0.5, 1.2),
    rates(0.4, 0.04, 0.5, 1, 1.8)
  )
}

export const codexPrices: PriceTable = {
  source: hyperPriceTable,
  asOf: '2026-12-11',
  rows
}
