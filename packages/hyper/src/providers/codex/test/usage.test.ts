import { sum } from 'radash'
import { describe, expect, test } from 'vitest'
import {
  type CountedUsage,
  countUsage,
  type ThreadTokenUsageBody,
  usageByModel,
  usagePrice
} from '../usage.js'

const frame = (
  input: number,
  output: number,
  marker: number
): ThreadTokenUsageBody => ({
  last: {
    inputTokens: input,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: 0,
    totalTokens: input + output
  },
  total: {
    inputTokens: input,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: 0,
    totalTokens: marker
  },
  modelContextWindow: 475_000
})

const sol = { model: 'gpt-6.2-sol', childThreadId: null }
const astraChild = {
  model: 'gpt-6.2-astra',
  childThreadId: '01a254ae-d523-7611-894f-cb6d317b4463'
}

describe('countUsage per-model totals', () => {
  test('keeps one running total per model, in first-seen order', () => {
    const first = countUsage(null, frame(80, 20, 100), sol)
    if (first === null) throw new Error('first request was not counted')
    const child = countUsage(first.usage, frame(10, 5, 15), astraChild)
    if (child === null) throw new Error('child request was not counted')
    const again = countUsage(child.usage, frame(40, 10, 150), sol)
    if (again === null) throw new Error('repeat request was not counted')
    const usage = again.usage
    expect(usage.models.map(total => total.model)).toEqual([
      'gpt-6.2-sol',
      'gpt-6.2-astra'
    ])
    expect(usage.models.map(total => total.tokens.total)).toEqual([150, 15])
    expect(sum(usage.models, total => total.tokens.total ?? 0)).toBe(
      usage.tokens.total
    )
    expect(sum(usage.models, total => total.costUsd ?? 0)).toBeCloseTo(
      usage.costUsd ?? -1,
      6
    )
  })
})

const twoModels = (): CountedUsage => {
  const first = countUsage(null, frame(80, 20, 100), sol)
  if (first === null) throw new Error('first request was not counted')
  const child = countUsage(first.usage, frame(10, 5, 15), astraChild)
  if (child === null) throw new Error('child request was not counted')
  return child.usage
}

describe('usageByModel', () => {
  const usage = twoModels()
  const named = {
    missing: false,
    tokens: usage.tokens,
    cost: usagePrice(usage),
    models: usage.models
  }

  test.each<[string, Parameters<typeof usageByModel>[0], boolean, unknown]>([
    [
      'totals that do not sum to the turn are a mismatch and omit byModel',
      {
        ...named,
        tokens: { ...usage.tokens, total: (usage.tokens.total ?? 0) + 1 }
      },
      false,
      'codex.usage.by-model-mismatch'
    ]
  ])('%s', (_, input, attached, problem) => {
    const result = usageByModel(input)
    expect(result.problem).toBe(problem)
    expect(result.byModel?.map(share => share.model)).toEqual(
      attached ? ['gpt-6.2-sol', 'gpt-6.2-astra'] : undefined
    )
  })
})
