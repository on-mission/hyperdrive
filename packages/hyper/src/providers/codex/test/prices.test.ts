import { describe, expect, test } from 'vitest'
import type { UsageTokens } from '../../../events/schema.js'
import { estimateCostUsd } from '../../../usage/prices.js'
import { codexPrices } from '../prices.js'

const prices = codexPrices.rows

/** The function returns micro-USD / 1_000_000, so the expectation is that division. */
const usd = (micro: number): number => micro / 1_000_000

const plain = (input: number, output: number): UsageTokens => ({
  input,
  cachedRead: 0,
  cacheCreation: 0,
  output,
  reasoning: null,
  total: null
})

/**
 * gpt-6-sol is $2 input, and $4 above its long-context cut of 272_000
 * prompt tokens. The cut is per request: one request at the cut is
 * 272_000×2 = 544_000 micro; one request at 272_001 is priced wholly at
 * the long rate, 272_001×4 = 1_088_004 micro.
 */
describe('codexPrices', () => {
  test('prices one gpt-6-sol request above 272,000 at the long-context rate', () => {
    expect(
      estimateCostUsd({ prices, model: 'gpt-6-sol', tokens: plain(272_001, 0) })
    ).toBe(usd(1_088_004))
  })

  test('doubles gpt-6-sol in fast mode, and does not price ultrafast', () => {
    expect(
      estimateCostUsd({
        prices,
        model: 'gpt-6-sol',
        tokens: plain(272_001, 0),
        speed: 'fast'
      })
    ).toBeCloseTo(usd(2 * 1_088_004), 12)
    expect(
      estimateCostUsd({
        prices,
        model: 'gpt-6-sol',
        tokens: plain(1, 1),
        speed: 'ultrafast'
      })
    ).toBeNull()
  })
})
