import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('open steers at turn end stay unsettled; steer-result works after reattach replay', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const start = {
    nodeBinary: process.execPath,
    mode: 'new' as const,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }
  let state = bundle.agent.fold.initial(start).state
  state.turn = 'turn-1'
  state.steers['late'] = true
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({ kind: 'turn-finished', status: 'finished', error: null })}\n`
  )
  const entry = keeper.record.at(-1)!
  const finished = bundle.agent.fold.apply(state, entry, {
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
  expect(finished.out).toContainEqual({
    type: 'turn-ended',
    turnId: 'turn-1',
    settled: false
  })
  state = finished.state
  expect(state.turn).toBe(null)
  expect(state.steers['late']).toBe(true)
  const reattached = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: start.folder,
    sessionId: start.sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] },
    body: {
      agentId: 'agent-1',
      settings: {},
      tools: [],
      modelId: 'grok-4.7',
      context: null
    }
  }).state
  reattached.steers['late'] = true
  const inbound = new FakeKeeper()
  inbound.inbound(
    `${JSON.stringify({
      kind: 'steer-result',
      commandId: 'late',
      outcome: 'accepted'
    })}\n`
  )
  const steerEntry = inbound.record.at(-1)!
  const handled = bundle.agent.fold.apply(reattached, steerEntry, {
    incarnation,
    startByte: 0,
    anchorAt: (byteOffset): MessageAnchor => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: steerEntry.stamp.seq,
      byteOffset
    })
  })
  expect(handled.out).toContainEqual({
    type: 'steer-result',
    commandId: 'late',
    outcome: 'accepted'
  })
  expect(handled.out).toContainEqual({
    type: 'steer-delivered',
    commandId: 'late'
  })
  expect(handled.state.steers['late']).toBeUndefined()
})
