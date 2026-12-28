import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/**
 * Every message agy sends is passed on as raw, exactly as received, once,
 * before what it maps to. Messages we send are not raw.
 */

const incarnation = 'raw' as Incarnation
const connection = 'stdio#0' as ConnectionId

const inbound: unknown[] = [
  {
    jsonrpc: '2.0',
    id: 'initialize',
    result: { agentInfo: { version: '1.6.0' } }
  },
  { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } },
  { jsonrpc: '2.0', id: 'session/set_model', result: {} },
  {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { update: { sessionUpdate: 'usage_update', used: 1, size: 9 } }
  },
  {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hi' }
      }
    }
  },
  { jsonrpc: '2.0', id: 'command/t/0', result: { stopReason: 'end_turn' } }
]

const run = (
  frames: readonly unknown[],
  dirs: readonly ('in' | 'out')[],
  splitAt?: number
) => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  let state: unknown = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: { model: 'gemini-4-carbon', settings: { effort: 'medium' } },
    tools: { tools: [], hash: '' }
  }).state
  const out: FoldOutput<Body>[] = []
  let seq = 0
  const feed = (dir: 'in' | 'out', text: string) => {
    seq += 1
    const entry: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(text),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: b => ({ incarnation, connection, dir, seq, byteOffset: b })
    }
    const step = provider.agent.fold.apply(state as never, entry, ctx) as {
      state: unknown
      out: FoldOutput<Body>[]
    }
    state = step.state
    out.push(...step.out)
  }
  frames.forEach((frame, index) => {
    const dir = dirs[index] ?? 'in'
    const text = `${JSON.stringify(frame)}\n`
    if (splitAt === undefined) feed(dir, text)
    else {
      feed(dir, text.slice(0, splitAt))
      feed(dir, text.slice(splitAt))
    }
  })
  return out
}

const rawOf = (out: readonly FoldOutput<Body>[]) =>
  out.filter(item => item.type === 'raw') as unknown as {
    frame: unknown
    key: string
  }[]

test('each message agy sends is raw once, exactly as received; what we send is not', () => {
  const sent = {
    jsonrpc: '2.0',
    id: 'initialize',
    method: 'initialize',
    params: {}
  }
  const out = run(
    [sent, ...inbound],
    ['out', ...inbound.map(() => 'in' as const)]
  )
  expect(rawOf(out).map(item => item.frame)).toEqual(inbound)
})

test('a message split across records is still one raw, and the same one', () => {
  const out = run(
    inbound,
    inbound.map(() => 'in' as const),
    7
  )
  expect(rawOf(out).map(item => item.frame)).toEqual(inbound)
})
