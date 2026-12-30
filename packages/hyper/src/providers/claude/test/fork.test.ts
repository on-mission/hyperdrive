import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { type MessageAnchor, opId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'
import { required } from './required.js'

test('fold retains finished turn fork points across settled body and correlates SDK result', async () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  await writer.write(lease, {
    connection: stdio,
    opId: opId.send(incarnation, 'prompt'),
    bytes: Buffer.from(
      JSON.stringify({ kind: 'input', message: { uuid: 'turn-1' } }) + '\n'
    )
  })
  keeper.completeNext('written')
  for (const frame of [
    {
      kind: 'message',
      message: { type: 'system', subtype: 'init', session_id: 'parent' }
    },
    {
      kind: 'message',
      message: {
        type: 'assistant',
        uuid: 'assistant-uuid',
        parent_tool_use_id: null,
        message: { id: 'api-id', content: [{ type: 'text', text: 'Hi' }] }
      }
    },
    { kind: 'message', message: { type: 'result', is_error: false } },
    { kind: 'fork-result', id: 'fork-1', sessionId: 'child' }
  ])
    keeper.inbound(JSON.stringify(frame) + '\n')
  const initial = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { folder: '/tmp' },
    tools: { hash: '', tools: [] }
  })
  const output = keeper.record.flatMap(
    entry =>
      bundle.agent.fold.apply(initial.state, entry, {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset =>
          ({
            incarnation,
            connection: stdio,
            dir: entry.kind === 'bytes' ? entry.dir : 'in',
            seq: entry.stamp.seq,
            byteOffset
          }) satisfies MessageAnchor
      }).out
  )
  const ended = output.find(item => item.type === 'turn-ended' && item.settled)
  if (ended?.type !== 'turn-ended' || !ended.settled)
    throw new Error('no settled body')
  const restored = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: ended.body
  }).state
  const through = bundle.agent.driver.encode(
    restored,
    {
      type: 'fork',
      point: { kind: 'through-turn', turnId: 'turn-1' },
      ephemeral: false
    },
    'fork-1'
  )
  if (!Array.isArray(through)) throw new Error('fork refused')
  expect(
    JSON.parse(Buffer.from(required(through[0]).bytes).toString())
  ).toEqual({
    kind: 'fork',
    id: 'fork-1',
    sessionId: 'parent',
    dir: '/tmp',
    upToMessageId: 'assistant-uuid'
  })
  expect(output).toContainEqual({
    type: 'fork-result',
    commandId: 'fork-1',
    result: { resume: { vendorSessionId: 'child' } }
  })
  expect(
    bundle.agent.driver.encode(
      restored,
      { type: 'fork', point: { kind: 'latest' }, ephemeral: true },
      'bad'
    )
  ).toHaveProperty('refused')
  expect(
    bundle.agent.driver.encode(
      restored,
      {
        type: 'fork',
        point: { kind: 'through-turn', turnId: 'missing' },
        ephemeral: false
      },
      'bad'
    )
  ).toHaveProperty('refused')
})
