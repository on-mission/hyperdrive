import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

test('malformed and unfamiliar SDK messages remain raw and do not stop later events', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn'
  const keeper = new FakeKeeper()
  const feed = (frame: unknown) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)
    if (!entry) throw new Error('missing entry')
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
  for (const message of [
    {
      type: 'stream_event',
      api_message_id: 'one',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text' }
      }
    },
    {
      type: 'assistant',
      message: { id: 'two', content: [{ type: 'server_tool_use' }] }
    },
    { type: 'user', message: { content: [{ type: 'tool_result' }] } },
    { type: 'future_protocol', data: { nested: [1, 'new'] } },
    { type: '', data: 'empty type' }
  ]) {
    const frame = { kind: 'message', message }
    const outputs = feed(frame)
    expect(outputs).toContainEqual(
      expect.objectContaining({ type: 'raw', frame })
    )
    if (message.type === '')
      expect(outputs.find(output => output.type === 'raw')).not.toHaveProperty(
        'label'
      )
  }
  const init = {
    kind: 'message',
    message: { type: 'system', subtype: 'init', session_id: 'sdk-session' }
  }
  expect(feed(init)).toContainEqual(
    expect.objectContaining({ type: 'raw', frame: init, label: 'system/init' })
  )
  expect(
    feed({
      kind: 'message',
      message: {
        type: 'assistant',
        message: { id: 'good', content: [{ type: 'text', text: 'still here' }] }
      }
    })
  ).toContainEqual(
    expect.objectContaining({
      type: 'final',
      event: expect.objectContaining({
        type: 'text.completed',
        text: 'still here'
      })
    })
  )
})
