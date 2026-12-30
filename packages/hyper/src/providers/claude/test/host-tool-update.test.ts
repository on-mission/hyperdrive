import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

test('a call admitted before a tool update keeps its original identity on replay', () => {
  const provider = claude({ clientName: 'Hyper' })
  const old = {
    name: 'old',
    description: 'Old',
    inputSchema: { type: 'object' },
    schemaVersion: 7
  }
  const target = {
    name: 'app',
    hash: 'new',
    tools: [
      {
        name: 'new',
        description: 'New',
        inputSchema: { type: 'object' },
        schemaVersion: 8
      }
    ]
  }
  const replay = () => {
    const state = provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'new',
      folder: '/',
      sessionId: 'session' as SessionId,
      incarnation,
      settings: {},
      tools: { name: 'app', hash: 'old', tools: [old] }
    }).state
    state.turn = 'turn'
    const keeper = new FakeKeeper()
    const feed = (dir: 'in' | 'note', value: unknown) => {
      keeper.inbound(`${JSON.stringify(value)}\n`)
      const last = keeper.record.at(-1)
      if (last?.kind !== 'bytes') throw Error('missing')
      const entry =
        dir === 'note'
          ? {
              kind: 'note' as const,
              stamp: last.stamp,
              opId: 'change',
              bytes: last.bytes
            }
          : last
      return provider.agent.fold.apply(state, entry, {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset =>
          ({
            incarnation,
            connection: dir === 'note' ? 'note' : ('stdio#0' as ConnectionId),
            dir,
            seq: entry.stamp.seq,
            byteOffset
          }) satisfies MessageAnchor
      }).out
    }
    const call = feed('in', {
      kind: 'callback',
      id: 'callback',
      name: 'host-tool',
      input: { name: 'old', arguments: {} }
    }).find(item => item.type === 'request-opened')
    if (call?.type !== 'request-opened' || call.what.kind !== 'tool-call')
      throw Error('missing call')
    feed('note', {
      type: 'command-note',
      commandId: 'change',
      note: { type: 'host-tools-target', tools: target }
    })
    feed('in', { kind: 'host-tools-result', id: 'change', status: 'applied' })
    const reply = provider.agent.driver.encode(
      state,
      {
        type: 'tool-result',
        request: call.request,
        result: { text: 'old result', failed: false }
      },
      call.request
    )
    if (
      !Array.isArray(reply) ||
      reply[0] === undefined ||
      !('bytes' in reply[0])
    )
      throw Error('missing reply')
    return {
      request: call.request,
      tool: call.what.tool,
      schema: call.what.schemaVersion,
      reply: JSON.parse(Buffer.from(reply[0].bytes).toString()),
      current: state.tools.map(tool => tool.name)
    }
  }
  const first = replay()
  expect(first).toMatchObject({
    tool: 'old',
    schema: 7,
    current: ['new'],
    reply: { id: 'callback', result: { content: [{ text: 'old result' }] } }
  })
  expect(replay()).toEqual(first)
})
