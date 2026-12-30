import { expect, test } from 'vitest'

test.each([
  { code: 'RATE_LIMITED_CHANGEABLE', message: 'Usage limit reached.' },
  // Recorded on December 21, 2026: the sentence is all Cursor sends.
  {
    message:
      "You've hit your usage limit You've saved $1479 on API model usage this month with Ultra. Switch to a different model or set a Spend Limit to continue with this model. Your usage limits will reset when your monthly cycle ends on 1/12/2027."
  }
])('a recorded model-limit result becomes a model-scoped public turn failure', async error => {
  const { cursor } = await import('../index.js')
  const { FakeKeeper, incarnation, stdio } = await import(
    '../../../test/fake-keeper.js'
  )
  const { logEntrySchema } = await import('../../../events/schema.js')
  const bundle = cursor({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp',
    sessionId: 'session' as import('../../../events/values.js').SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn'
  state.modelId = 'gpt-6-luna'
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({ kind: 'turn-finished', status: 'error', error })}\n`
  )
  const entry = keeper.record.at(-1)!
  const out = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: entry.stamp.seq,
      byteOffset
    })
  }).out
  const completed = out.find(
    item => item.type === 'event' && item.event.type === 'turn.completed'
  )
  if (completed?.type !== 'event') throw new Error('Missing completed turn')
  const publicEvent = logEntrySchema.parse({
    ...completed.event,
    id: 'event',
    sessionId: 'session',
    at: 1,
    formatVersion: 1
  })
  expect(publicEvent).toMatchObject({
    type: 'turn.completed',
    outcome: 'failed',
    failure: {
      kind: 'limit-reached',
      message: error.message,
      model: 'gpt-6-luna',
      vendorCode: error.code ?? null
    }
  })
})
