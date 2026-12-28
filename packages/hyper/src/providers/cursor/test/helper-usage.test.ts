import { expect, test } from 'vitest'
import { itemState, mapCursorUpdate } from '../events.js'

test('helper turn-ended emits usage immediately without touching main pending usage', () => {
  const state = itemState()
  const main = mapCursorUpdate(
    'session',
    'turn',
    'grok-4.7',
    {
      type: 'turn-ended',
      usage: {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      }
    },
    new Set(),
    undefined,
    state,
    { deferMainTurnUsageCost: true }
  )
  expect(main).toHaveLength(0)
  expect(state.pendingTurnUsage).toBeDefined()
  const helper = mapCursorUpdate(
    'session',
    'turn',
    'grok-4.7',
    {
      type: 'turn-ended',
      usage: {
        inputTokens: 9,
        outputTokens: 4,
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      }
    },
    new Set(),
    'helper-1',
    state,
    { deferMainTurnUsageCost: true }
  )
  expect(helper).toMatchObject([
    {
      type: 'usage',
      helperId: 'helper-1',
      tokens: { input: 9, output: 4, total: 13 }
    }
  ])
  expect(state.pendingTurnUsage?.inputTokens).toBe(1)
})

// One run, two Cursor turns (recorded on SDK 1.6.1): each turn-ended carries
// its own turn's usage, so the turn's usage is their sum.
test('every turn-ended of a run counts toward the turn', async () => {
  const { flushPendingTurnUsage } = await import('../events.js')
  const state = itemState()
  for (const usage of [
    {
      inputTokens: 28495,
      outputTokens: 146,
      cacheReadTokens: 28032,
      cacheWriteTokens: 0,
      reasoningTokens: 83
    },
    {
      inputTokens: 31757,
      outputTokens: 178,
      cacheReadTokens: 30464,
      cacheWriteTokens: 0,
      reasoningTokens: 117
    }
  ])
    mapCursorUpdate(
      'session',
      'turn',
      'default',
      { type: 'turn-ended', usage },
      new Set(),
      undefined,
      state,
      { deferMainTurnUsageCost: true }
    )
  expect(
    flushPendingTurnUsage('session', 'turn', 'default', state)
  ).toMatchObject([
    {
      type: 'usage',
      tokens: {
        input: 60252,
        cachedRead: 58496,
        output: 324,
        reasoning: 200
      }
    }
  ])
})
