import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('malformed and unfamiliar worker frames stay raw and do not block later events', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const keeper = new FakeKeeper()
  const feed = (frame: unknown) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)
    if (entry === undefined) throw new Error('missing entry')
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: stdio,
          dir: 'in',
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  }
  for (const frame of [
    { kind: 'not-a-real-kind', data: true },
    { kind: 'delta', update: null }
  ]) {
    const outputs = feed(frame)
    expect(
      outputs.some(
        item =>
          item.type === 'raw' &&
          JSON.stringify(item.frame) === JSON.stringify(frame)
      )
    ).toBe(true)
  }
  expect(
    feed({
      kind: 'delta',
      update: { type: 'text-delta', text: 'still here' }
    }).some(
      item =>
        item.type === 'event' &&
        item.event.type === 'text.delta' &&
        item.event['text'] === 'still here'
    )
  ).toBe(true)
})
