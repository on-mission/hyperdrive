import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

const start = () => {
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  const keeper = new FakeKeeper()
  const apply = (value: unknown) => {
    keeper.inbound(`${JSON.stringify(value)}\n`)
    const frame = keeper.record.at(-1)
    if (frame?.kind !== 'bytes') throw new Error('Missing frame')
    return provider.agent.fold.apply(state, frame, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: frame.stamp.seq,
        byteOffset
      })
    }).out
  }
  return { state, apply }
}

const prompt = (text: string) => ({
  kind: 'prompt-submit',
  value: { hook_event_name: 'UserPromptSubmit', prompt: text }
})
const messageStart = (id: string) => ({
  kind: 'message',
  message: {
    type: 'stream_event',
    event: { type: 'message_start', message: { id } }
  }
})
const events = (out: readonly { type: string }[]) =>
  out.flatMap(item => ('event' in item ? [item.event] : []))

test.each([
  'Reply with the single word TICK.',
  '<task-notification>\n<task-id>b1</task-id>\n<event>EVENT1</event>\n</task-notification>\n雪 '
])('a turn Claude starts by itself shows its prompt word for word: %j', text => {
  const { apply } = start()
  expect(events(apply(prompt(text)))).toEqual([])
  expect(events(apply(messageStart('m1')))).toEqual([
    {
      type: 'turn.started',
      turnId: 'vendor/m1',
      startedBy: { kind: 'vendor' }
    },
    {
      type: 'message.user',
      turnId: 'vendor/m1',
      text,
      steer: false,
      sentBy: { kind: 'vendor' }
    }
  ])
})

test('a prompt seen while a turn is open is ours, and is never shown again', () => {
  const { state, apply } = start()
  state.turn = 'ours'
  apply(prompt('our own message'))
  expect(state.vendorPrompt).toBeNull()
})

test('a held prompt goes with the next turn Claude opens only, never a later one', () => {
  const { state, apply } = start()
  apply(prompt('one'))
  apply({
    kind: 'message',
    message: { type: 'result', subtype: 'success', is_error: false }
  })
  expect(state.vendorPrompt).toBeNull()
  const second = events(apply(messageStart('m2')))
  expect(second).toEqual([
    { type: 'turn.started', turnId: 'vendor/m2', startedBy: { kind: 'vendor' } }
  ])
})

const lifecycle = (state: string, uuid: string, wake = false) => ({
  kind: 'message',
  message: {
    type: 'command_lifecycle',
    command_uuid: uuid,
    state,
    ...(wake ? { wakeup_source: 'loop_wakeup' } : {})
  }
})
const result = {
  kind: 'message',
  message: { type: 'result', subtype: 'success', is_error: false }
}
const brief = (out: readonly { type: string }[]) =>
  events(out).map(event => {
    const { type, turnId, text } = event as Record<string, unknown>
    return text === undefined ? [type, turnId] : [type, turnId, text]
  })

test('a prompt the hook reports before Claude’s start frame goes with that turn, and no later one', () => {
  const { state, apply } = start()
  apply(prompt('Reply with WOKE.'))
  expect(brief(apply(lifecycle('started', 'w1', true)))).toEqual([
    ['turn.started', 'vendor/w1'],
    ['message.user', 'vendor/w1', 'Reply with WOKE.']
  ])
  expect(state.vendorPrompt).toBeNull()
  expect(state.vendorPromptTurn).toBeNull()
  apply(result)
  apply(lifecycle('completed', 'w1'))
  expect(brief(apply(messageStart('m2')))).toEqual([
    ['turn.started', 'vendor/m2']
  ])
})

test('a command of Claude’s own that ends with no result ends its turn; one with a result ends once', () => {
  const { state, apply } = start()
  apply(lifecycle('started', 'w1', true))
  expect(brief(apply(lifecycle('completed', 'w1')))).toEqual([
    ['turn.completed', 'vendor/w1']
  ])
  expect(state.turn).toBeNull()
  expect(state.vendorPromptTurn).toBeNull()
  apply(lifecycle('started', 'w2', true))
  expect(
    brief(apply(result)).filter(([type]) => type === 'turn.completed')
  ).toEqual([['turn.completed', 'vendor/w2']])
  expect(brief(apply(lifecycle('completed', 'w2')))).toEqual([])
})

test('a Stop during a command of Claude’s own that ends with no result ends it stopped, and the next turn starts clean', () => {
  const { state, apply } = start()
  apply(lifecycle('started', 'w1', true))
  state.interruptReason = 'stop'
  state.interrupted = true
  state.usageModel = 'claude-haiku-5-5'
  const out = apply(lifecycle('completed', 'w1'))
  expect(
    events(out).filter(
      event => (event as { type: string }).type === 'turn.completed'
    )
  ).toEqual([
    { type: 'turn.completed', turnId: 'vendor/w1', outcome: 'stopped' }
  ])
  expect(out).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', turnId: 'vendor/w1' })
  )
  expect(state.interruptReason).toBeNull()
  expect(state.interrupted).toBe(false)
  expect(state.usageModel).toBeNull()
  expect(state.closedTools).toEqual({})
  apply(lifecycle('started', 'w2', true))
  expect(
    events(apply(result)).filter(
      event => (event as { type: string }).type === 'turn.completed'
    )
  ).toEqual([
    { type: 'turn.completed', turnId: 'vendor/w2', outcome: 'completed' }
  ])
})

test('a request still open in a command of Claude’s own that ends with no result is closed with it', () => {
  const { state, apply } = start()
  apply(lifecycle('started', 'w1', true))
  state.pending['request-1'] = {
    id: 'callback-1',
    name: 'permission',
    turnId: 'vendor/w1'
  }
  const out = apply(lifecycle('completed', 'w1'))
  expect(out).toContainEqual({
    type: 'request-closed',
    request: 'request-1',
    how: 'turn-ended'
  })
  expect(state.pending).toEqual({})
})
