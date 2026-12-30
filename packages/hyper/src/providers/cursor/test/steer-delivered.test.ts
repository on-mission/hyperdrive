import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const start = {
  nodeBinary: process.execPath,
  mode: 'new' as const,
  folder: '/work',
  sessionId: 'session' as SessionId,
  incarnation,
  settings: {},
  tools: { hash: '', tools: [] }
}

const applyInbound = (
  state: ReturnType<
    ReturnType<typeof cursor>['agent']['fold']['initial']
  >['state'],
  frame: unknown,
  seq: number
) => {
  const bundle = cursor({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  keeper.inbound(`${JSON.stringify(frame)}\n`)
  const entry = keeper.record.at(-1)
  if (entry === undefined) throw new Error('missing entry')
  return bundle.agent.fold.apply(state, entry, {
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
}

test('accepted steer-result emits steer-delivered and records one user message', () => {
  const state = cursor({ clientName: 'Hyper' }).agent.fold.initial(start).state
  state.turn = 'turn-1'
  state.steers['steer-1'] = true
  const result = applyInbound(
    state,
    { kind: 'steer-result', commandId: 'steer-1', outcome: 'accepted' },
    1
  )
  expect(result.out).toContainEqual({
    type: 'steer-result',
    commandId: 'steer-1',
    outcome: 'accepted'
  })
  expect(result.out).toContainEqual({
    type: 'steer-delivered',
    commandId: 'steer-1'
  })
  expect(
    result.out.filter(output => output.type === 'steer-delivered')
  ).toHaveLength(1)

  const directory = mkdtempSync(join(tmpdir(), 'hyper-cursor-steer-'))
  const store = DurableSessionStore.create<null>(directory, {
    sessionId: start.sessionId,
    providerId: cursor({ clientName: 'Hyper' }).id,
    bodyVersion: 1,
    settings: {},
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  })
  void store.ledger.saveCommand({
    id: 'steer-1',
    command: { type: 'steer', text: 'NEXT' },
    owningTurnId: 'turn-1',
    writes: []
  })
  store.recordSteer('steer-1', 'accepted')
  const first = store.deliverSteer('steer-1')
  const second = store.deliverSteer('steer-1')
  expect(first).toBeDefined()
  expect(second).toBeUndefined()
  expect(
    first?.display.filter(
      item => item.type === 'event' && item.event.type === 'message.user'
    )
  ).toHaveLength(1)
  store.close()
})

test('replay from a fresh fold emits steer-delivered exactly once again', () => {
  const frame = {
    kind: 'steer-result',
    commandId: 'steer-1',
    outcome: 'accepted'
  }
  const once = () => {
    const state = cursor({ clientName: 'Hyper' }).agent.fold.initial(
      start
    ).state
    state.turn = 'turn-1'
    state.steers['steer-1'] = true
    return applyInbound(state, frame, 1).out.filter(
      output => output.type === 'steer-delivered'
    )
  }
  expect(once()).toEqual([{ type: 'steer-delivered', commandId: 'steer-1' }])
  expect(once()).toEqual([{ type: 'steer-delivered', commandId: 'steer-1' }])
})

test('a worker error leaves delivery unknown with the original error', () => {
  const state = cursor({ clientName: 'Hyper' }).agent.fold.initial(start).state
  state.turn = 'turn-1'
  state.steers['steer-1'] = true
  const error = { message: 'fixture error', code: 'FIXTURE' }
  const result = applyInbound(
    state,
    { kind: 'steer-unknown', commandId: 'steer-1', error },
    1
  )
  expect(result.out).toContainEqual({
    type: 'steer-unknown',
    commandId: 'steer-1',
    failure: {
      code: 'steer-outcome-unknown',
      message: 'fixture error',
      raw: error
    }
  })
  expect(
    result.out.some(
      item => item.type === 'steer-result' && item.outcome === 'missed'
    )
  ).toBe(false)
  expect(result.state.steers).toEqual({})
})
