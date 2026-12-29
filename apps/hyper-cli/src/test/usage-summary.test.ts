import type { SharedEntry } from '@on-mission/hyperdrive'
import { describe, expect, test } from 'vitest'
import { requireProvider } from '../providers.js'
import {
  aggregateUsage,
  type SessionFacts,
  type UsageSummaryGroup,
  type UsageTokenSums
} from '../usage-summary.js'

type UsageEntry = Extract<SharedEntry, { type: 'usage' }>
type UsageTokens = UsageEntry['tokens']
type NamedModel = NonNullable<UsageEntry['modelName']>
type UsageModelShare = NonNullable<UsageEntry['byModel']>[number]

const blank = {
  input: null,
  cachedRead: null,
  cacheCreation: null,
  output: null,
  reasoning: null,
  total: null
} satisfies UsageTokens

/**
 * Summed token fields. An unknown field has a null sum and is `missing`
 * that many times: once per contribution (a counted turn or a `byModel`
 * share) that did not report it.
 */
const counts = (
  known: Partial<Record<keyof UsageTokens, number>>,
  missing: number
): UsageTokenSums => {
  const field = (key: keyof UsageTokens) => {
    const value = known[key]
    if (value === undefined) return { sum: null, missing }
    return { sum: value, missing: 0 }
  }
  return {
    input: field('input'),
    cachedRead: field('cachedRead'),
    cacheCreation: field('cacheCreation'),
    cacheCreationExtended: field('cacheCreationExtended'),
    output: field('output'),
    reasoning: field('reasoning'),
    total: field('total')
  }
}

const usage = (
  tokens: UsageTokens,
  costUsd: number,
  byModel: UsageModelShare[] | undefined,
  modelName?: NamedModel
): UsageEntry => ({
  formatVersion: 1,
  id: 'usage-turn-1',
  sessionId: 'session-1',
  at: 1,
  type: 'usage',
  turnId: 'turn-1',
  model: 'gpt-5.4',
  tokens,
  cost: { usd: costUsd, source: 'vendor' },
  context: { used: null, limit: null },
  ...(byModel === undefined ? {} : { byModel }),
  ...(modelName === undefined ? {} : { modelName })
})

const share = (
  model: string,
  known: Partial<Record<keyof UsageTokens, number | null>>,
  costUsd: number
): UsageModelShare => ({
  model,
  tokens: { ...blank, ...known },
  cost: { usd: costUsd, source: 'vendor' }
})

const group = (
  model: string,
  name: NamedModel,
  turns: number,
  tokens: UsageTokenSums,
  vendor: number
): UsageSummaryGroup => ({
  provider: 'codex',
  model,
  name,
  turns,
  turnsWithoutUsage: 0,
  turnsWithoutCost: 0,
  turnsWithIncompleteTokens: 0,
  tokens,
  costUsd: { vendor, estimate: null, unknown: 0 }
})

// What Codex's model id parser reads, written out so a test does not share
// the code's own fallback.
const parsedGpt54: NamedModel = {
  id: 'gpt-5.4',
  maker: 'GPT',
  family: null,
  version: null
}
const parsedGpt54Mini: NamedModel = {
  id: 'gpt-5.4-mini',
  maker: 'GPT',
  family: 'Mini',
  version: '5.4'
}

const turnTotals = (turns: number, tokens: UsageTokenSums, vendor: number) => ({
  turns,
  turnsWithoutUsage: 0,
  turnsWithoutCost: 0,
  turnsWithIncompleteTokens: 0,
  tokens,
  costUsd: { vendor, estimate: null, unknown: 0 }
})

const rows: {
  name: string
  sessions: SessionFacts[]
  groups: UsageSummaryGroup[]
  totals: ReturnType<typeof turnTotals>
}[] = [
  {
    name: 'a byModel turn splits shares, counts one turn, and keeps the turn totals',
    sessions: [
      {
        provider: 'codex',
        sessionModel: 'gpt-5.4',
        completedTurnIds: ['turn-1'],
        usageByTurn: new Map([
          [
            'turn-1',
            usage({ ...blank, input: 10, output: 5, total: 15 }, 0.3, [
              share('gpt-5.4', { input: 6, output: 4, total: 10 }, 0.2),
              share('gpt-5.4-mini', { input: null, output: 1, total: 5 }, 0.1)
            ])
          ]
        ])
      }
    ],
    groups: [
      // Unreported fields: missing once for the turn, once for its share.
      group(
        'gpt-5.4',
        parsedGpt54,
        1,
        counts({ input: 6, output: 4, total: 10 }, 2),
        0.2
      ),
      // Share-only model: no turn, missing once for its share.
      group(
        'gpt-5.4-mini',
        parsedGpt54Mini,
        0,
        counts({ output: 1, total: 5 }, 1),
        0.1
      )
    ],
    totals: {
      turns: 1,
      turnsWithoutUsage: 0,
      turnsWithoutCost: 0,
      turnsWithIncompleteTokens: 0,
      tokens: counts({ input: 10, output: 5, total: 15 }, 1),
      costUsd: { vendor: 0.3, estimate: null, unknown: 0 }
    }
  }
]

describe('aggregateUsage', () => {
  test.each(rows)('$name', ({ sessions, groups, totals }) => {
    expect(aggregateUsage(sessions, [requireProvider('codex')])).toEqual({
      groups,
      totals
    })
  })
})
