import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test.each([
  { endedModel: 'sdk-actual', resultModel: undefined, model: 'sdk-actual' },
  { endedModel: undefined, resultModel: undefined, model: 'grok-4.7' }
])('turn usage combines cost with model $model', ({
  endedModel,
  resultModel,
  model
}) => {
  const bundle = cursor({ clientName: 'Hyper' })
  let state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  state.modelId = 'grok-4.7'
  const costFrame = { kind: 'turn-usage-cost', cost: 0.02 }
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({
      kind: 'delta',
      onDelta: {
        update: {
          type: 'turn-ended',
          model: endedModel,
          usage: {
            inputTokens: 2,
            outputTokens: 3,
            cacheReadTokens: 0,
            cacheWriteTokens: 0
          }
        }
      }
    })}\n${JSON.stringify(costFrame)}\n${JSON.stringify({
      kind: 'turn-finished',
      status: 'finished',
      result: { model: resultModel }
    })}\n`
  )
  const usageEvents: unknown[] = []
  const raws: unknown[] = []
  for (const entry of keeper.record) {
    const result = bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: (byteOffset): MessageAnchor => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      })
    })
    state = result.state
    for (const output of result.out) {
      if (output.type === 'raw') raws.push(output.frame)
      if (output.type === 'event' && output.event.type === 'usage')
        usageEvents.push(output.event)
    }
  }
  expect(raws).toContainEqual(costFrame)
  expect(
    raws.some(
      frame =>
        typeof frame === 'object' &&
        frame !== null &&
        (frame as { onDelta?: unknown }).onDelta !== undefined
    )
  ).toBe(true)
  expect(usageEvents).toHaveLength(1)
  expect(usageEvents[0]).toMatchObject({
    model,
    cost: { usd: 0.02, source: 'vendor' },
    tokens: { input: 2, output: 3, total: 5 }
  })
})
