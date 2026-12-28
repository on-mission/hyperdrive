import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import type { RequestId } from '../../keeper/record.js'
import { requestId } from '../../keeper/record.js'
import type { FoldOutput, OpenRequest } from '../../providers/contract.js'
import {
  FakeKeeper,
  incarnation,
  sessionId,
  stdio
} from '../../test/fake-keeper.js'
import { fakeProvider, line } from '../../test/fake-provider.js'
import {
  CommandInbox,
  type HostCommand,
  requestHoldsSession
} from '../commands.js'
import { MemorySessionLedger } from '../ledger.js'
import type { PumpEffects } from '../pump.js'
import { pump } from '../pump.js'
import { createSend } from '../send/send.js'

const origin = { turnId: null, helperId: null, caller: null }
const blocking: OpenRequest = {
  kind: 'approval',
  origin,
  subject: { type: 'approval.requested', subject: { kind: 'command' } }
}
const nonBlocking: OpenRequest = {
  kind: 'approval',
  origin,
  subject: {
    type: 'approval.requested',
    blocking: false,
    subject: { kind: 'folder-trust', folder: '/work', gates: [] }
  }
}
const question: OpenRequest = {
  kind: 'question',
  origin,
  question: {
    type: 'question',
    questionId: 'q',
    questions: [
      {
        id: '1',
        text: 'Which?',
        options: [],
        multiSelect: false,
        allowsText: true
      }
    ],
    request: null
  }
}
const toolCall: OpenRequest = {
  kind: 'tool-call',
  origin: { turnId: 'turn', helperId: null, caller: null },
  callId: 'call',
  tool: 'test',
  schemaVersion: 1,
  input: null
}

const command = (
  type: 'prompt' | 'prompt-batch' | 'steer' | 'continue'
): HostCommand => {
  if (type === 'prompt') return { type, text: 'hello' }
  if (type === 'steer') return { type, text: 'go on' }
  if (type === 'continue')
    return { type, turn: { turnId: 't', outcome: 'completed' } }
  return {
    type,
    messages: [
      { messageId: 'one', text: 'one' },
      { messageId: 'two', text: 'two' }
    ]
  }
}

const sendIdle = async (
  open: OpenRequest,
  type: 'prompt' | 'prompt-batch' | 'steer' | 'continue'
) => {
  const started = new Set<string>()
  const requests = new Map<RequestId, OpenRequest>([
    ['open' as RequestId, open]
  ])
  const live = {
    ready: true,
    requests,
    result: new Promise(() => {}),
    commands: {
      send: async () => ({ delivery: 'written' as const }),
      notify: () => {}
    },
    store: {
      deferredResult: () => undefined,
      promptRejected: () => false,
      promptStart: (id: string) => {
        if (started.has(id)) return { turnId: 'started' }
        started.add(id)
        return undefined
      },
      state: () => ({ activeTurnId: null, savedSeq: 0 }),
      definition: { providerId: 'test' }
    }
  }
  const { send } = createSend({
    files: {} as never,
    gates: {
      isChanging: () => false,
      startChange: () => {},
      endChange: () => {}
    } as never,
    lifecycle: {
      signal: () => new AbortController().signal,
      phase: () => 'open',
      ownsFolder: () => true,
      acceptsCommands: () => true
    } as never,
    roster: { get: () => live } as never,
    receipts: {
      finishPrompt: async ({ receipt }: { receipt: { delivery: string } }) =>
        receipt
    } as never,
    steers: {} as never,
    interactiveRequest: (() => undefined) as never,
    ensureAgent: (async () => ({ ok: true })) as never,
    restart: (async () => undefined) as never,
    resend: (async () => ({ delivery: 'written' })) as never,
    releaseHeldQueue: () => {},
    goalReplies: new Map()
  })
  const result = await send({
    sessionId: 'session' as SessionId,
    id: `${type}-1`,
    command: command(type),
    idleOnly: true
  })
  return result.refused?.code ?? result.delivery
}

test.each([
  ['prompt-batch', 'question-open'],
  ['continue', 'question-open'],
  ['prompt', 'written'],
  ['steer', 'turn-running']
] as const)('an idle blocking approval holds a %s the way it did before', async (type, held) => {
  expect(await sendIdle(blocking, type)).toBe(held)
})

test.each([
  'prompt-batch',
  'continue',
  'prompt',
  'steer'
] as const)('an open question still holds an idle %s', async type => {
  expect(await sendIdle(question, type)).toBe('question-open')
})

test.each([
  'prompt-batch',
  'continue',
  'prompt'
] as const)('an idle non-blocking approval does not hold a %s', async type => {
  expect(await sendIdle(nonBlocking, type)).toBe('written')
})

test('an open tool call still makes the session busy', () => {
  expect(requestHoldsSession([toolCall])).toBe(true)
  expect(requestHoldsSession([blocking])).toBe(true)
  expect(requestHoldsSession([question])).toBe(true)
  expect(requestHoldsSession([nonBlocking])).toBe(false)
  expect(requestHoldsSession(undefined)).toBe(false)
})

const encoded = [{ connection: stdio, bytes: Buffer.from('command') }]

const host = (
  keeper: FakeKeeper,
  agent: ReturnType<typeof fakeProvider>['agent'] = {
    ...fakeProvider().agent,
    driver: { encode: () => encoded }
  }
) => {
  const ledger = new MemorySessionLedger()
  const commands = new CommandInbox()
  const controller = new AbortController()
  const effects: PumpEffects<null> = {
    commit: vi.fn(async () => {}),
    openRequest: vi.fn(),
    closeRequest: vi.fn(),
    unknownWrite: vi.fn()
  }
  const result = pump({
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: null,
      shownKeys: new Set(),
      finalizedItems: new Set()
    },
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start: {
      nodeBinary: process.execPath,
      mode: 'continue',
      sessionId,
      incarnation,
      body: null,
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] }
    },
    effects,
    ledger,
    commands,
    signal: controller.signal
  })
  return {
    commands,
    effects,
    async stop() {
      controller.abort()
      await result
    }
  }
}

const askAgent = () => {
  const base = fakeProvider().agent
  return {
    ...base,
    driver: { encode: () => encoded },
    fold: {
      ...base.fold,
      apply(
        state: Parameters<typeof base.fold.apply>[0],
        entry: Parameters<typeof base.fold.apply>[1],
        ctx: Parameters<typeof base.fold.apply>[2]
      ) {
        if (entry.kind === 'bytes' && entry.dir === 'in') {
          const frame = JSON.parse(Buffer.from(entry.bytes).toString()) as {
            type?: string
          }
          if (frame.type === 'ask') {
            const request = requestId({
              incarnation,
              connection: stdio,
              vendorRequestId: 'ask',
              firstSeen: {
                incarnation,
                connection: stdio,
                dir: 'in',
                seq: entry.stamp.seq,
                byteOffset: 0
              }
            })
            const out: FoldOutput<null>[] = [
              {
                type: 'request-opened',
                request,
                what: question
              }
            ]
            return { state, out }
          }
        }
        return base.fold.apply(state, entry, ctx)
      }
    }
  }
}

const outcome = async (
  inbound: string,
  type: 'prompt' | 'prompt-batch' | 'steer' | 'continue',
  agent?: ReturnType<typeof fakeProvider>['agent']
) => {
  const keeper = new FakeKeeper()
  keeper.inbound(inbound)
  const session = host(keeper, agent)
  try {
    await vi.waitFor(() =>
      expect(session.effects.openRequest).toHaveBeenCalled()
    )
    const result = await session.commands.send(`${type}-1`, command(type))
    return result.refused?.code ?? result.delivery
  } finally {
    await session.stop()
  }
}

const blockingFrame = line({
  type: 'approval',
  id: 1,
  subject: { type: 'approval.requested', subject: { kind: 'command' } }
})
const trustFrame = line({
  type: 'approval',
  id: 2,
  subject: { blocking: false }
})

test('an idle blocking approval holds only a batch in the pump', async () => {
  expect(await outcome(blockingFrame, 'prompt-batch')).toBe('question-open')
  expect(await outcome(blockingFrame, 'prompt')).toBe('queued')
  expect(await outcome(blockingFrame, 'steer')).toBe('turn-idle')
  expect(await outcome(blockingFrame, 'continue')).toBe('queued')
})

test('an open question holds only a batch in the pump', async () => {
  const agent = askAgent()
  const frame = `${JSON.stringify({ type: 'ask' })}\n`
  expect(await outcome(frame, 'prompt-batch', agent)).toBe('question-open')
  expect(await outcome(frame, 'prompt', agent)).toBe('queued')
  expect(await outcome(frame, 'steer', agent)).toBe('turn-idle')
  expect(await outcome(frame, 'continue', agent)).toBe('queued')
})

test('a non-blocking approval and a tool call do not hold a batch', async () => {
  expect(await outcome(trustFrame, 'prompt-batch')).toBe('queued')
  expect(
    await outcome(
      line({ type: 'request', id: 'call', turn: 'turn' }),
      'prompt-batch'
    )
  ).toBe('queued')
})

test('a running turn waiting on a blocking approval still takes a steer', async () => {
  const inbound = line({ type: 'start', turn: 'turn' }) + blockingFrame
  expect(await outcome(inbound, 'steer')).toBe('queued')
  expect(await outcome(inbound, 'prompt-batch')).toBe('turn-running')
})
