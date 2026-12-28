import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type {
  FoldContext,
  FoldOutput,
  AnyProvider as Provider
} from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/**
 * A stand-in recording of two turns: a tool call and an approval in the
 * first, a plain answer in the second. The same bytes are replayed three
 * ways: one entry per frame, split at every byte, and with the host replaced
 * after the first turn settles. Events and state must agree.
 */

const incarnation = 'replay' as Incarnation
const connection = 'stdio#0' as ConnectionId

type Recorded = { dir: 'in' | 'out'; frames: unknown[] }

const recording: Recorded[] = [
  {
    dir: 'out',
    frames: [
      { jsonrpc: '2.0', id: 'initialize', method: 'initialize', params: {} }
    ]
  },
  { dir: 'in', frames: [{ jsonrpc: '2.0', id: 'initialize', result: {} }] },
  {
    dir: 'out',
    frames: [
      { jsonrpc: '2.0', id: 'session/new', method: 'session/new', params: {} }
    ]
  },
  {
    dir: 'in',
    frames: [{ jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }]
  },
  {
    dir: 'out',
    frames: [
      {
        jsonrpc: '2.0',
        id: 'command/one/0',
        method: 'session/prompt',
        params: {}
      }
    ]
  },
  {
    dir: 'in',
    frames: [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Looking. ' }
          }
        }
      },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            kind: 'execute',
            name: 'run',
            rawInput: { CommandLine: 'npm test' }
          }
        }
      },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'completed',
            content: [
              { type: 'content', content: { type: 'text', text: 'ok' } }
            ]
          }
        }
      },
      {
        jsonrpc: '2.0',
        id: 'agy-approval',
        method: 'session/request_permission',
        params: {
          sessionId: 'v1',
          toolCall: {
            toolCallId: 't2',
            kind: 'execute',
            rawInput: { CommandLine: 'rm -i x' }
          },
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'no', kind: 'reject_once' }
          ]
        }
      },
      {
        jsonrpc: '2.0',
        id: 'command/one/0',
        result: { stopReason: 'end_turn' }
      }
    ]
  },
  {
    dir: 'out',
    frames: [
      {
        jsonrpc: '2.0',
        id: 'command/two/0',
        method: 'session/prompt',
        params: {}
      }
    ]
  },
  {
    dir: 'in',
    frames: [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Bye.' }
          }
        }
      },
      {
        jsonrpc: '2.0',
        id: 'command/two/0',
        result: { stopReason: 'end_turn' }
      }
    ]
  }
]

/** Every frame's bytes, in record order, as one stream per direction. */
const bytesOf = (frames: unknown[]) =>
  Buffer.from(frames.map(frame => `${JSON.stringify(frame)}\n`).join(''))

type Piece = { dir: 'in' | 'out'; bytes: Buffer }

/** One piece per recorded write or read. */
const perEntry = (): Piece[] =>
  recording.map(item => ({ dir: item.dir, bytes: bytesOf(item.frames) }))

/** The `in` stream split at every byte, with the outbound writes where they were. */
const splitEverywhere = (cut: number): Piece[] => {
  const pieces: Piece[] = []
  for (const item of recording) {
    const bytes = bytesOf(item.frames)
    if (item.dir === 'out') {
      pieces.push({ dir: 'out', bytes })
      continue
    }
    for (let at = 0; at < bytes.length; at += cut)
      pieces.push({
        dir: 'in',
        bytes: bytes.subarray(at, Math.min(bytes.length, at + cut))
      })
  }
  return pieces
}

const feed = (
  provider: Provider,
  state: unknown,
  pieces: readonly Piece[],
  startSeq = 0
): { state: unknown; out: FoldOutput<Body>[] } => {
  let current = state as never
  const out: FoldOutput<Body>[] = []
  pieces.forEach((piece, index) => {
    const seq = startSeq + index
    const entry: RecordEntry = {
      kind: 'bytes',
      dir: piece.dir,
      connection,
      opId: null,
      bytes: piece.bytes,
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: piece.dir,
        seq,
        byteOffset
      })
    }
    const step = provider.agent.fold.apply(current, entry, ctx)
    current = step.state as never
    out.push(...(step.out as FoldOutput<Body>[]))
  })
  return { state: current, out }
}

/** The outputs that say what happened, without the positions they were found at. */
const normal = (out: readonly FoldOutput<Body>[]) =>
  out.map(item => {
    const copy = { ...(item as Record<string, unknown>) }
    delete copy['key']
    if (copy['type'] === 'request-opened' || copy['type'] === 'request-closed')
      copy['request'] = 'REQUEST'
    if (copy['type'] === 'turn-ended') delete copy['replayFrom']
    return copy
  })

/** The state a later fold would need to match, without where it stopped reading. */
const shape = (state: Record<string, unknown>) => ({
  vendorSessionId: state['vendorSessionId'],
  ready: state['ready'],
  turn: state['turn'],
  sent: state['sent'],
  prompts: state['prompts'],
  failed: state['failed'],
  latest: state['latest'],
  interruptReason: state['interruptReason'],
  pendingCount: Object.keys(state['pending'] as object).length,
  items: state['items']
})

const provider = antigravity({ clientName: 'Hyper test' })
const start = () =>
  provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })

test('one entry per frame, and every split of the bytes, give the same events and state', () => {
  const whole = feed(provider, start().state, perEntry())
  expect(whole.out.filter(item => item.type === 'turn-ended')).toHaveLength(2)
  expect(whole.out.map(item => item.type)).toContain('request-opened')
  for (const cut of [1, 2, 3, 5, 8, 13, 40]) {
    const split = feed(provider, start().state, splitEverywhere(cut))
    expect(normal(split.out), `cut every ${cut} bytes`).toEqual(
      normal(whole.out)
    )
    expect(shape(split.state as Record<string, unknown>)).toEqual(
      shape(whole.state as Record<string, unknown>)
    )
  }
})

test('a host that takes over after the first turn settles gives the same second turn', () => {
  const whole = feed(provider, start().state, perEntry())
  const firstEnd = whole.out.find(item => item.type === 'turn-ended')
  expect(firstEnd).toBeDefined()
  const body = (firstEnd as unknown as { body: never }).body
  // The second turn's entries alone, from the saved body.
  const resumed = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: body as never
  })
  const secondTurn = recording
    .slice(6)
    .map(item => ({ dir: item.dir, bytes: bytesOf(item.frames) }))
  const taken = feed(provider, resumed.state, secondTurn, 100)
  const wholeSecond = whole.out.slice(whole.out.indexOf(firstEnd!) + 1)
  expect(
    normal(taken.out).filter(
      item => (item as { turnId?: string }).turnId === 'two'
    )
  ).toEqual(
    normal(wholeSecond).filter(
      item => (item as { turnId?: string }).turnId === 'two'
    )
  )
})
