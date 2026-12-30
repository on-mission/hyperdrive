import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { opId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('a successful SDK finish stays completed even after a mid-turn stop note', async () => {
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
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  const lease = await writer.identify().then(() => writer.acquire(1, 1))
  await writer.note(lease, {
    opId: opId.note(incarnation, 'command', 'stop-mid'),
    bytes: Buffer.from(
      JSON.stringify({
        type: 'interrupt-intent',
        commandId: 'stop-mid',
        reason: 'stop'
      })
    )
  })
  const noteEntry = keeper.record[0]
  if (noteEntry === undefined) throw new Error('missing note')
  const anchorAt = (byteOffset: number): MessageAnchor => ({
    incarnation,
    connection: stdio,
    dir: 'note',
    seq: noteEntry.stamp.seq,
    byteOffset
  })
  state = bundle.agent.fold.apply(state, noteEntry, {
    incarnation,
    startByte: 0,
    anchorAt
  }).state
  expect(state.interruptReason).toBe('stop')
  const inboundKeeper = new FakeKeeper()
  inboundKeeper.inbound(
    `${JSON.stringify({ kind: 'turn-finished', status: 'finished', error: null })}\n`
  )
  const inbound = inboundKeeper.record.at(-1)!
  const result = bundle.agent.fold.apply(state, inbound, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: inbound.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(
    result.out.find(
      item => item.type === 'event' && item.event.type === 'turn.completed'
    )
  ).toMatchObject({ event: { outcome: 'completed' } })
})
