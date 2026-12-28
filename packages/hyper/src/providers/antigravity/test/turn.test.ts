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

const entry = (
  dir: 'in' | 'out',
  frames: readonly unknown[],
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => {
  const bytes = Buffer.from(
    frames.map(frame => `${JSON.stringify(frame)}\n`).join('')
  )
  return {
    entry: {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes,
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    },
    ctx: {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq,
        byteOffset
      })
    }
  }
}

const ready = () => {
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
  const init = entry(
    'in',
    [{ jsonrpc: '2.0', id: 'initialize', result: {} }],
    0
  )
  state = provider.agent.fold.apply(state, init.entry, init.ctx).state
  const made = entry(
    'in',
    [{ jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }],
    1
  )
  state = provider.agent.fold.apply(state, made.entry, made.ctx).state
  return { provider, state }
}

test('a refused prompt ends the turn failed, with agy’s own message and code', () => {
  const { provider, state: start } = ready()
  const sent = entry(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    2
  )
  const opened = provider.agent.fold.apply(start, sent.entry, sent.ctx)
  expect(opened.out).toContainEqual({
    type: 'turn-started',
    turnId: 'c1',
    commandId: 'c1'
  })
  const refused = entry(
    'in',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        error: { code: -32603, message: 'Quota exhausted.' }
      }
    ],
    3
  )
  const done = provider.agent.fold.apply(
    opened.state,
    refused.entry,
    refused.ctx
  )
  expect(done.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        outcome: 'failed',
        error: 'Quota exhausted.',
        failure: expect.objectContaining({
          vendorCode: -32603,
          message: 'Quota exhausted.'
        })
      })
    })
  )
  expect(done.out).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', turnId: 'c1', settled: true })
  )
})

test('streamed text is a delta per chunk, then one final with the whole text', () => {
  const { provider, state: start } = ready()
  const sent = entry(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c2/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    2
  )
  const { state } = provider.agent.fold.apply(start, sent.entry, sent.ctx)
  const chunks = entry(
    'in',
    [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: 'Hel' }
          }
        }
      },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: 'lo' }
          }
        }
      },
      { jsonrpc: '2.0', id: 'command/c2/0', result: { stopReason: 'end_turn' } }
    ],
    3
  )
  const out = provider.agent.fold.apply(state, chunks.entry, chunks.ctx).out
  const deltas = out.filter(
    item =>
      item.type === 'event' &&
      (item.event as unknown as { type: string }).type === 'text.delta'
  )
  expect(
    deltas.map(item =>
      item.type === 'event'
        ? (item.event as unknown as { text: string }).text
        : ''
    )
  ).toEqual(['Hel', 'lo'])
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'final',
      vendorItemId: 'c2:text:1',
      event: expect.objectContaining({ type: 'text.completed', text: 'Hello' })
    })
  )
  expect(out).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', turnId: 'c2', settled: true })
  )
})

test.each([
  'stop',
  'fail',
  'exit'
] as const)('an Antigravity %s keeps the partial answer', terminal => {
  const { provider, state: start } = ready()
  const fold = provider.agent.fold
  const sent = entry(
    'out',
    [{ id: 'command/c1/0', method: 'session/prompt' }],
    2
  )
  const opened = fold.apply(start, sent.entry, sent.ctx)
  const streamed = entry(
    'in',
    [
      {
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: 'partial' }
          }
        }
      }
    ],
    3
  )
  const partial = fold.apply(opened.state, streamed.entry, streamed.ctx)
  expect(partial.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'text.delta',
        turnId: 'c1',
        text: 'partial'
      })
    })
  )
  let state = partial.state
  const end = entry('in', [], 4)
  if (terminal === 'stop') {
    state = fold.apply(
      state,
      {
        kind: 'note',
        opId: 'stop',
        stamp: end.entry.stamp,
        bytes: Buffer.from(
          JSON.stringify({ type: 'interrupt-intent', reason: 'stop' })
        )
      },
      end.ctx
    ).state
  }
  const reply = entry(
    'in',
    [
      terminal === 'stop'
        ? { id: 'command/c1/0', result: { stopReason: 'cancelled' } }
        : {
            id: 'command/c1/0',
            error: { code: -32603, message: 'fixture refused' }
          }
    ],
    5
  )
  const result =
    terminal === 'exit'
      ? fold.apply(
          state,
          { kind: 'exit', stamp: end.entry.stamp, code: 1, signal: null },
          end.ctx
        )
      : fold.apply(state, reply.entry, reply.ctx)
  expect(result.out.filter(output => output.type === 'final')).toEqual([
    expect.objectContaining({
      event: expect.objectContaining({
        type: 'text.completed',
        turnId: 'c1',
        text: 'partial'
      })
    })
  ])
  if (terminal !== 'exit')
    expect(result.out).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          type: 'turn.completed',
          outcome: terminal === 'stop' ? 'stopped' : 'failed'
        })
      })
    )
})
