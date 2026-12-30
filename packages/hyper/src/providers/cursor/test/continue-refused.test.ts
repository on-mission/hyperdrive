import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'
import { startCursorSdkWorker } from '../sdk-worker.js'

const stubSdk = (resumeTurn?: () => Promise<never>) =>
  ({
    Cursor: { models: { list: async () => [{ id: 'm', displayName: 'm' }] } },
    Agent: {
      create: async () => ({
        agentId: 'a',
        close: () => {},
        getUsage: async () => ({}),
        send: async () => {
          throw new Error('send is not a continue')
        },
        ...(resumeTurn === undefined ? {} : { resumeTurn })
      }),
      disposeLocalStores: async () => {}
    },
    RateLimitError: class extends Error {},
    AuthenticationError: class extends Error {}
  }) as never

const continueWith = async (input: {
  open: boolean
  modelId: string
  resumeTurn?: () => Promise<never>
}) => {
  const frames: Record<string, unknown>[] = []
  const worker = startCursorSdkWorker({
    sdk: stubSdk(input.resumeTurn),
    send: frame => frames.push(frame as Record<string, unknown>)
  })
  if (input.open)
    await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
  frames.length = 0
  worker.beginPrompt('s')
  await worker.sendTurn({
    sessionKey: 's',
    commandId: 'continue',
    resume: true,
    text: '',
    modelId: input.modelId,
    hostTools: []
  })
  return frames
}

// Every way a continue can fail before the SDK accepts it answers the
// continue. None of them is a turn's end: no turn began.
test.each([
  {
    name: 'the SDK refuses',
    open: true,
    modelId: 'm',
    resumeTurn: async () => {
      throw Object.assign(new Error('nothing saved'), {
        code: 'resume_nothing_saved'
      })
    }
  },
  { name: 'the model is not in the catalogue', open: true, modelId: 'gone' },
  { name: 'the SDK has no resumeTurn', open: true, modelId: 'm' },
  { name: 'the session is missing', open: false, modelId: 'm' }
])('a continue that fails before it is accepted is refused: $name', async input => {
  const frames = await continueWith(input)
  expect(frames.map(frame => frame['kind'])).toEqual(['continue-refused'])
  expect(frames[0]).toMatchObject({ commandId: 'continue' })
  expect((frames[0]?.['error'] as { message?: string }).message).toBeTypeOf(
    'string'
  )
})

const pending = (
  frame: Record<string, unknown>,
  /** A turn already open when the frame arrives. */
  openTurn: string | null = null
) => {
  const bundle = cursor({ clientName: 'Hyper' })
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.opened = true
  state.continuing = { commandId: 'continue', turnId: 'cut' }
  state.turn = openTurn
  const keeper = new FakeKeeper()
  keeper.inbound(`${JSON.stringify(frame)}\n`)
  const entry = keeper.record.at(-1)
  if (entry === undefined) throw new Error('missing entry')
  const result = bundle.agent.fold.apply(state, entry, {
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
  })
  return { bundle, result }
}

test('the fold ends a pending continue on a worker turn-finished with no turn', () => {
  const { bundle, result } = pending({
    kind: 'turn-finished',
    status: 'error',
    error: { message: 'lost' }
  })
  expect(result.state.continuing).toBeNull()
  expect(result.out.filter(item => item.type === 'prompt-rejected')).toEqual([
    expect.objectContaining({
      commandId: 'continue',
      failure: expect.objectContaining({ code: 'cursor-continue-refused' })
    })
  ])
  expect(
    result.out.some(
      item => item.type === 'event' && item.event.type === 'turn.completed'
    )
  ).toBe(false)
  // The session takes a turn again.
  const next = bundle.agent.driver.encode(
    result.state,
    { type: 'prompt', text: 'next' },
    'next'
  )
  expect(Array.isArray(next)).toBe(true)
})

// An error frame names no command and also follows a failed cancel, open or
// steer: the SDK may still take the continue.
test('a worker error frame does not answer a pending continue', () => {
  const { result } = pending({ kind: 'error', message: 'cancel failed' })
  expect(result.state.continuing).toEqual({
    commandId: 'continue',
    turnId: 'cut'
  })
  expect(result.out.some(item => item.type === 'prompt-rejected')).toBe(false)
  expect(result.out.some(item => item.type === 'problem')).toBe(true)
})

test('a continue the worker reports as started while a turn is open leaves that turn and is reported', () => {
  const { result } = pending(
    { kind: 'continue-started', commandId: 'continue' },
    'running'
  )
  expect(result.state.turn).toBe('running')
  expect(result.state.continuing).toBeNull()
  expect(result.out.some(item => item.type === 'turn-started')).toBe(false)
  expect(result.out.some(item => item.type === 'problem')).toBe(true)
})
