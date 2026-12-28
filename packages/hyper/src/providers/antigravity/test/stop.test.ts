import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { antigravity } from '../index.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId

const frames = (
  dir: 'in' | 'out',
  list: readonly unknown[],
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(list.map(item => `${JSON.stringify(item)}\n`).join('')),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
})

const note = (
  seq: number,
  record: unknown
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'note',
    opId: `note/${seq}`,
    bytes: Buffer.from(JSON.stringify(record)),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  } as RecordEntry,
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq,
      byteOffset
    })
  }
})

/** A provider with a prompt sent, so a turn is open as `commandId`. */
const running = (commandId: string) => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  for (const [seq, frame] of [
    [0, { jsonrpc: '2.0', id: 'initialize', result: {} }],
    [1, { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }]
  ] as const) {
    const step = frames('in', [frame], seq)
    state = provider.agent.fold.apply(state, step.entry, step.ctx).state
  }
  const prompt = frames(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: `command/${commandId}/0`,
        method: 'session/prompt',
        params: {}
      }
    ],
    2
  )
  state = provider.agent.fold.apply(state, prompt.entry, prompt.ctx).state
  return { provider, state }
}

const finish = (commandId: string, stopReason: string, seq: number) =>
  frames(
    'in',
    [{ jsonrpc: '2.0', id: `command/${commandId}/0`, result: { stopReason } }],
    seq
  )

test('a stop the user asked for ends the turn stopped, and cancels in agy', () => {
  const { provider, state: start } = running('c1')
  const stopped = provider.agent.fold.apply(
    start,
    note(3, { type: 'interrupt-intent', commandId: 'x', reason: 'stop' }).entry,
    note(3, {}).ctx
  )
  expect(stopped.out).toEqual([])
  const cancel = provider.agent.driver.encode(
    stopped.state,
    { type: 'interrupt', reason: 'stop' },
    'x'
  )
  const [sent] = cancel as readonly { bytes: Uint8Array }[]
  expect(JSON.parse(Buffer.from(sent!.bytes).toString())).toEqual({
    jsonrpc: '2.0',
    method: 'session/cancel',
    params: { sessionId: 'v1' }
  })
  const done = finish('c1', 'cancelled', 4)
  expect(
    provider.agent.fold.apply(stopped.state, done.entry, done.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: { type: 'turn.completed', turnId: 'c1', outcome: 'stopped' }
    })
  )
})

test('a shell command still running when Stop is taken ends stopped, even when agy reports it failed', () => {
  const { provider, state: start } = running('c3')
  const marked = provider.agent.fold.apply(
    start,
    note(3, { type: 'interrupt-intent', commandId: 'x', reason: 'stop' }).entry,
    note(3, {}).ctx
  )
  const begun = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-stop',
            name: 'run_command',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { CommandLine: 'sleep 20' }
          }
        }
      }
    ],
    4
  )
  const started = provider.agent.fold.apply(
    marked.state,
    begun.entry,
    begun.ctx
  )
  const failed = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-stop',
            status: 'failed',
            content: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: 'Command was terminated by signal or canceled.'
                }
              }
            ]
          }
        }
      }
    ],
    5
  )
  const ended = provider.agent.fold.apply(
    started.state,
    failed.entry,
    failed.ctx
  )
  expect(ended.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        toolCallId: 'tc-stop',
        status: 'stopped'
      })
    })
  )
})

test.each([
  'same-process',
  'takeover'
])('a prior unanswered prompt cannot confirm the next turn after %s', mode => {
  const { provider, state } = running('c1')
  state.question = {
    key: 'question' as never,
    questions: [],
    turn: 'c1'
  }
  const stopped = note(3, { type: 'interrupt-intent', reason: 'stop' })
  const ended = provider.agent.fold.apply(state, stopped.entry, stopped.ctx)
  const settled = ended.out.find(
    item => item.type === 'turn-ended' && item.settled
  )
  if (settled?.type !== 'turn-ended' || !settled.settled)
    throw new Error('Missing settled body')
  expect(settled.body.unanswered).toEqual(['command/c1/0'])
  let current =
    mode === 'same-process'
      ? ended.state
      : provider.agent.fold.initial({
          nodeBinary: process.execPath,
          mode: 'continue',
          folder: '/tmp/antigravity-test',
          sessionId: 'live' as SessionId,
          incarnation,
          settings: {},
          tools: { tools: [], hash: '' },
          body: settled.body
        }).state
  const next = frames(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c2/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    4
  )
  current = provider.agent.fold.apply(current, next.entry, next.ctx).state
  const output = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'output' }
          }
        }
      }
    ],
    5
  )
  let seen = provider.agent.fold.apply(current, output.entry, output.ctx)
  expect(seen.out).not.toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({ type: 'turn.confirmed' })
    })
  )
  const earlierReply = finish('c1', 'cancelled', 6)
  current = provider.agent.fold.apply(
    seen.state,
    earlierReply.entry,
    earlierReply.ctx
  ).state
  const nextOutput = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v1',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'thought' }
          }
        }
      }
    ],
    7
  )
  seen = provider.agent.fold.apply(current, nextOutput.entry, nextOutput.ctx)
  expect(seen.out).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        type: 'turn.confirmed',
        commandId: 'c2'
      })
    })
  )
})

test('a stop with no turn running is refused as turn-ended', () => {
  const { provider, state: start } = running('c1')
  const done = finish('c1', 'end_turn', 3)
  const { state } = provider.agent.fold.apply(start, done.entry, done.ctx)
  expect(
    provider.agent.driver.encode(
      state,
      { type: 'interrupt', reason: 'stop' },
      'x'
    )
  ).toEqual({
    refused: { code: 'turn-ended', message: 'Antigravity turn is not running.' }
  })
})
