import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation, sessionId } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

test.each([
  'prompt',
  'steer'
] as const)('Claude %s goes with the human origin', type => {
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
  state.ready = true
  state.session = 'vendor-session'
  if (type === 'steer') state.turn = 'turn'
  const result = bundle.agent.driver.encode(
    state,
    { type, text: 'hello' },
    'message'
  )
  expect(Array.isArray(result)).toBe(true)
  if (!Array.isArray(result)) throw Error('input refused')
  expect(result).toHaveLength(1)
  const expected = {
    kind: 'input',
    route: type,
    message: {
      type: 'user',
      uuid: 'message',
      session_id: 'vendor-session',
      message: { role: 'user', content: 'hello' },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
      ...(type === 'steer' ? { priority: 'next' } : {})
    }
  }
  expect(Buffer.from(result[0]!.bytes)).toEqual(
    Buffer.from(`${JSON.stringify(expected)}\n`)
  )
})

test('Claude writes one envelope with ordered message blocks and separate handoff context', () => {
  const { agent } = claude({ clientName: 'Hyper' })
  const { state } = agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.ready = true
  const writes = agent.driver.encode(
    state,
    {
      type: 'prompt-batch',
      context: 'Previous conversation',
      messages: [
        {
          messageId: 'one',
          text: ' first ',
          images: [{ data: 'YQ==', mediaType: 'image/png' }]
        },
        { messageId: 'two', text: 'second' }
      ]
    },
    'batch'
  )
  if (!Array.isArray(writes)) throw new Error('Batch refused')
  const [write] = writes
  if (write === undefined || 'note' in write)
    throw new Error('No batch envelope')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(Buffer.from(write.bytes).toString())).toMatchObject({
    kind: 'input',
    message: {
      uuid: 'batch',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Previous conversation' },
          { type: 'text', text: ' first ' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'YQ==' }
          },
          { type: 'text', text: 'second' }
        ]
      }
    }
  })
})

test('Claude sends a pending handoff as a block of its own in front of the message', () => {
  const { agent } = claude({ clientName: 'Hyper' })
  const { state } = agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.ready = true
  const contentOf = (command: Parameters<typeof agent.driver.encode>[1]) => {
    const writes = agent.driver.encode(state, command, 'message')
    if (!Array.isArray(writes)) throw new Error('Prompt refused')
    const [write] = writes
    if (write === undefined || 'note' in write) throw new Error('No envelope')
    return JSON.parse(Buffer.from(write.bytes).toString()).message.message
      .content
  }
  // The command stays whole and last, which is where Claude runs it from.
  expect(
    contentOf({
      type: 'prompt',
      context: 'Previous conversation',
      text: '/compact'
    })
  ).toEqual([
    { type: 'text', text: 'Previous conversation' },
    { type: 'text', text: '/compact' }
  ])
  expect(
    contentOf({ type: 'prompt', context: 'Previous conversation', text: '' })
  ).toEqual([{ type: 'text', text: 'Previous conversation' }])
  expect(contentOf({ type: 'prompt', text: '/compact' })).toBe('/compact')
})

test('Claude is asked to compact with its own command, sent even while a turn runs', () => {
  const { agent } = claude({ clientName: 'Hyper' })
  const { state } = agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.ready = true
  state.turn = 'running'
  const writes = agent.driver.encode(
    state,
    { type: 'compact', instructions: 'Keep the plan.' },
    'compact-1'
  )
  if (!Array.isArray(writes)) throw new Error('Compact refused')
  const [note, write] = writes
  expect(note).toEqual({ note: { type: 'compact-requested' } })
  if (write === undefined || 'note' in write) throw new Error('No envelope')
  expect(JSON.parse(Buffer.from(write.bytes).toString())).toMatchObject({
    kind: 'input',
    route: 'prompt',
    message: {
      uuid: 'compact-1',
      message: { role: 'user', content: '/compact Keep the plan.' }
    }
  })
})
