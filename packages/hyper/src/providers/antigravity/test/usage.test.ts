import { describe, expect, test } from 'vitest'
import type { UsageTokens } from '../../../events/schema.js'
import type { UsageCost } from '../../../usage/by-model.js'
import { promptUsageEvents } from '../usage.js'

const envelope = { sessionId: 'hyper-1', turnId: 'turn-1' }
const model = 'gemini-4-carbon-medium'

const usageEvent = (tokens: UsageTokens, cost: UsageCost = null) => ({
  ...envelope,
  type: 'usage',
  model,
  tokens,
  cost,
  context: { used: null, limit: null }
})

// agy excludes cache from inputTokens, so input is 10 + 2 + 1 = 13 below.
describe('Antigravity prompt usage', () => {
  test.each([
    {
      name: 'thought reported on top of output',
      usage: { outputTokens: 4, thoughtTokens: 3, totalTokens: 20 },
      tokens: { input: 13, output: 7, reasoning: 3, total: 20 },
      clauses: []
    },
    {
      name: 'thought reported inside output',
      usage: { outputTokens: 4, thoughtTokens: 3, totalTokens: 17 },
      tokens: { input: 13, output: 4, reasoning: 3, total: 17 },
      clauses: []
    },
    {
      name: 'a total matching neither relationship',
      usage: { outputTokens: 4, thoughtTokens: 3, totalTokens: 25 },
      tokens: { input: null, output: null, reasoning: null, total: 25 },
      clauses: []
    },
    {
      name: 'thought inside an output smaller than it',
      usage: { outputTokens: 2, thoughtTokens: 3, totalTokens: 15 },
      tokens: { input: 13, output: 2, reasoning: null, total: 15 },
      clauses: ['reasoning > output']
    }
  ])('$name', ({ usage, tokens, clauses }) => {
    const fullTokens: UsageTokens = {
      cachedRead: 2,
      cacheCreation: 1,
      ...tokens
    }
    // 10 uncached ($4/M = 40 micro) + 2 cache read ($0.20/M = round(0.4) = 0 micro) + 1 cache write ($4/M = 4 micro) + output ($20/M)
    const expectedCost: UsageCost =
      fullTokens.input === null || fullTokens.output === null
        ? null
        : {
            usd: (40 + 0 + 4 + fullTokens.output * 20) / 1_000_000,
            source: 'estimate'
          }
    const expected = usageEvent(fullTokens, expectedCost)
    expect(
      promptUsageEvents({
        envelope,
        model,
        results: [
          {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 10,
              cachedReadTokens: 2,
              cachedWriteTokens: 1,
              ...usage
            }
          }
        ],
        context: { used: null, limit: null }
      })
    ).toEqual(
      clauses.length === 0
        ? [expected]
        : [
            expected,
            {
              ...envelope,
              type: 'diagnostic.unmapped',
              method: `session/prompt.usage: ${clauses.join('; ')}`
            }
          ]
    )
  })

  // Captured from agy 1.5.22 (turn-2): a cache read and no thought tokens.
  test('a captured prompt result keeps cache reads inside input', () => {
    expect(
      promptUsageEvents({
        envelope,
        model,
        results: [
          {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 12898,
              outputTokens: 99,
              cachedReadTokens: 3563,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 16560
            }
          }
        ],
        context: { used: null, limit: null }
      })
    ).toEqual([
      usageEvent(
        {
          input: 16461,
          cachedRead: 3563,
          cacheCreation: 0,
          output: 99,
          reasoning: 0,
          total: 16560
        },
        {
          usd:
            (12898 * 4 + Math.round((3563 * 200_000) / 1_000_000) + 99 * 20) /
            1_000_000,
          source: 'estimate'
        }
      )
    ])
  })

  // Captured from agy: a prompt, then one steered in while it ran. Each
  // result counts only its own tokens.
  test('two prompts in one turn add up to one usage event', () => {
    const result = (
      inputTokens: number,
      outputTokens: number,
      cachedReadTokens: number,
      totalTokens: number
    ) => ({
      stopReason: 'end_turn',
      usage: {
        inputTokens,
        outputTokens,
        cachedReadTokens,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens
      }
    })
    expect(
      promptUsageEvents({
        envelope,
        model,
        results: [result(15516, 26, 0, 15542), result(4358, 73, 11324, 15755)],
        context: { used: null, limit: null }
      })
    ).toEqual([
      usageEvent(
        {
          input: 31198,
          cachedRead: 11324,
          cacheCreation: 0,
          output: 99,
          reasoning: 0,
          total: 31297
        },
        {
          usd:
            (15516 * 4 +
              26 * 20 +
              (4358 * 4 +
                Math.round((11324 * 200_000) / 1_000_000) +
                73 * 20)) /
            1_000_000,
          source: 'estimate'
        }
      )
    ])
  })
})
