import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('each inbound worker frame gets exactly one raw with the same payload', () => {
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
  const frames = [
    { kind: 'opened', agentId: 'agent-1' },
    {
      kind: 'delta',
      update: { type: 'text-delta', text: 'hello' }
    },
    { kind: 'not-mapped' }
  ] as const
  for (const frame of frames) {
    const keeper = new FakeKeeper()
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)!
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
    const raws = result.out.filter(output => output.type === 'raw')
    expect(raws).toHaveLength(1)
    expect(raws[0]?.frame).toEqual(frame)
    state = result.state
  }
})
