import { describe, expect, test } from 'vitest'
import type { UsageTokens } from '../../../events/schema.js'
import { cacheCostUsd, estimateCostUsd } from '../../../usage/prices.js'
import { claudePrices } from '../prices.js'

const prices = claudePrices.rows

/** The function returns micro-USD / 1_000_000, so the expectation is that division. */
const usd = (micro: number): number => micro / 1_000_000

const tokens = (
  fields: Partial<UsageTokens> &
    Pick<UsageTokens, 'input' | 'cachedRead' | 'cacheCreation' | 'output'>
): UsageTokens => ({
  reasoning: null,
  total: null,
  ...fields
})

const plain = (input: number, output: number) =>
  tokens({ input, cachedRead: 0, cacheCreation: 0, output })

/**
 * Opus 5.5 is $4 / $0.20 / $5 (5m write) / $8 (1h write) / $20 per million.
 * Split: input 100_000, cached 10_000, creation 30_000, extended 10_000,
 * output 2_000. Uncached is 60_000.
 * 60_000×4 + 10_000×0.20 + 20_000×5 + 10_000×8 + 2_000×20 = 462_000 micro.
 * Extended omitted prices the whole 30_000 write at $5: 432_000 micro.
 */
const opusSplit = tokens({
  input: 100_000,
  cachedRead: 10_000,
  cacheCreation: 30_000,
  cacheCreationExtended: 10_000,
  output: 2_000
})

describe('claudePrices', () => {
  test('prices Opus 5.5 with a 5-minute and 1-hour cache-write split at each rate', () => {
    expect(
      estimateCostUsd({ prices, model: 'claude-opus-5-5', tokens: opusSplit })
    ).toBe(usd(462_000))
  })

  test('prices Haiku 5.5 by prompt length, cache reads included in the length', () => {
    const at = (input: number, cachedRead: number) =>
      estimateCostUsd({
        prices,
        model: 'claude-haiku-5-5',
        tokens: tokens({ input, cachedRead, cacheCreation: 0, output: 1_000 })
      })
    // At the cut: 10,000 × $0.10 + 90,000 × $0.01 + 1,000 × $0.50.
    expect(at(100_000, 90_000)).toBeCloseTo(
      (10_000 * 0.1 + 90_000 * 0.01 + 1_000 * 0.5) / 1e6,
      12
    )
    // One over: the whole request at $0.50 / $0.05 / $2.50. Each part is
    // rounded to a micro-dollar, so 10,001 × $0.50 is 5,001 micro.
    expect(at(100_001, 90_000)).toBe(
      (5_001 + 90_000 * 0.05 + 1_000 * 2.5) / 1e6
    )
  })

  test('doubles Opus 5.5 in fast mode, and does not price Sonnet 5.5 fast', () => {
    expect(
      estimateCostUsd({
        prices,
        model: 'claude-opus-5-5',
        tokens: opusSplit,
        speed: 'fast'
      })
    ).toBeCloseTo(usd(2 * 462_000), 12)
    expect(
      estimateCostUsd({
        prices,
        model: 'claude-sonnet-5-5',
        tokens: plain(1, 1),
        speed: 'fast'
      })
    ).toBeNull()
  })

  test("Ray's worked example: Opus 5.5, a million read and 100,000 written for 5 minutes", () => {
    const cache = cacheCostUsd({
      prices,
      model: 'claude-opus-5-5',
      tokens: tokens({
        input: 1_100_000,
        cachedRead: 1_000_000,
        cacheCreation: 100_000,
        output: 0
      })
    })
    expect(cache).toEqual({
      readPaid: 0.2,
      readFullPrice: 4,
      writePaid: 0.5,
      writeFullPrice: 0.4
    })
    if (cache === null) throw new Error('unpriced')
    // Net savings: value − paid for reads − (paid for writes − normal input).
    expect(
      cache.readFullPrice -
        cache.readPaid -
        (cache.writePaid - cache.writeFullPrice)
    ).toBeCloseTo(3.7, 9)
  })

  test("Haiku 5.5's cache band follows the request's whole prompt", () => {
    const read = (input: number) =>
      cacheCostUsd({
        prices,
        model: 'claude-haiku-5-5',
        tokens: tokens({
          input,
          cachedRead: 90_000,
          cacheCreation: 0,
          output: 0
        })
      })
    // At or under 100k: read $0.01, input $0.10. Over: read $0.05, input $0.50.
    expect(read(100_000)).toEqual({
      readPaid: 0.0009,
      readFullPrice: 0.009,
      writePaid: 0,
      writeFullPrice: 0
    })
    expect(read(100_001)).toEqual({
      readPaid: 0.0045,
      readFullPrice: 0.045,
      writePaid: 0,
      writeFullPrice: 0
    })
  })
})
