import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import type { ToolSocketState } from '../../tool-socket.js'
import { grok } from '../index.js'

const incarnation = 'replay' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'replay' })

const start = {
  nodeBinary: process.execPath,
  mode: 'new' as const,
  sessionId: 'session' as SessionId,
  incarnation,
  folder: '/work',
  settings: { model: 'grok-4.7', permission: 'full' },
  tools: { hash: 'none', tools: [] }
}

const line = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`)

const entry = (
  seq: number,
  dir: 'in' | 'out',
  value: unknown
): RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: line(value),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const context = (item: RecordEntry): FoldContext => ({
  incarnation,
  startByte: 0,
  anchorAt: byteOffset => ({
    incarnation,
    connection,
    dir: item.kind === 'bytes' ? item.dir : 'note',
    seq: item.stamp.seq,
    byteOffset
  })
})

const project = (
  outputs: readonly FoldOutput<{
    sessionId: string | null
    endedTurnId: string | null
  }>[]
) =>
  outputs.map(output => {
    if (output.type === 'event' || output.type === 'final')
      return {
        type: output.event['type'],
        key: output.key,
        turnId: output.event['turnId'] ?? null,
        text: output.event['text'] ?? output.event['message'] ?? null
      }
    if (output.type === 'raw') return { type: output.type }
    if (output.type === 'turn-started')
      return { type: output.type, turnId: output.turnId }
    if (output.type === 'turn-ended')
      return {
        type: output.type,
        turnId: output.turnId,
        settled: output.settled
      }
    if (output.type === 'vendor-session')
      return { type: output.type, id: output.resume.vendorSessionId }
    if (output.type === 'send')
      return { type: output.type, actionId: output.actionId }
    return { type: output.type }
  })

const recording = [
  entry(1, 'out', {
    jsonrpc: '2.0',
    id: 'initialize',
    method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: {} }
  }),
  entry(2, 'in', {
    jsonrpc: '2.0',
    id: 'initialize',
    result: { protocolVersion: 1 }
  }),
  entry(3, 'out', {
    jsonrpc: '2.0',
    id: 'session',
    method: 'session/new',
    params: { cwd: '/work', mcpServers: [] }
  }),
  entry(4, 'in', {
    jsonrpc: '2.0',
    id: 'session',
    result: { sessionId: 'vendor-1' }
  }),
  entry(5, 'out', {
    jsonrpc: '2.0',
    id: 'command/hello/0',
    method: 'session/prompt',
    params: {
      sessionId: 'vendor-1',
      prompt: [{ type: 'text', text: 'Reply with only MAPLE.' }]
    }
  }),
  entry(6, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'MAPLE' }
      }
    }
  }),
  entry(7, 'in', {
    jsonrpc: '2.0',
    id: 'command/hello/0',
    result: { stopReason: 'end_turn' }
  }),
  entry(8, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      update: {
        sessionUpdate: 'last_turn_summary',
        summary: 'Said MAPLE.'
      }
    }
  })
]

const steps = (items: readonly RecordEntry[]) => {
  let { state, out } = provider.agent.fold.initial(start)
  const folded = [project(out)]
  for (const item of items) {
    const next = provider.agent.fold.apply(state, item, context(item))
    state = next.state
    folded.push(project(next.out))
  }
  return folded
}

test('every inbound message is one raw frame, and a split replay does not double it', () => {
  let { state } = provider.agent.fold.initial(start)
  for (const item of recording) {
    const next = provider.agent.fold.apply(state, item, context(item))
    state = next.state
    const raws = next.out.filter(output => output.type === 'raw')
    if (item.kind !== 'bytes' || item.dir !== 'in') {
      expect(raws).toEqual([])
      continue
    }
    expect(raws).toHaveLength(1)
    expect(raws[0]).toMatchObject({
      type: 'raw',
      frame: JSON.parse(Buffer.from(item.bytes).toString())
    })
  }
})

test('replaying the prompt whole or split at every entry agrees', () => {
  const whole = steps(recording)
  for (let cut = 0; cut <= recording.length; cut += 1)
    expect(steps(recording.slice(0, cut))).toEqual(whole.slice(0, cut + 1))
  const done = whole[7] ?? []
  expect(done).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'text.completed', text: 'MAPLE' }),
      expect.objectContaining({ type: 'turn.completed', turnId: 'hello' }),
      expect.objectContaining({ type: 'turn-ended', settled: true })
    ])
  )
  const late = whole[8] ?? []
  expect(late.some(item => item.type === 'turn-started')).toBe(false)
  expect(late).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'notice',
        text: 'Said MAPLE.',
        turnId: 'hello'
      })
    ])
  )
})

test('summary notices retain their kind', () => {
  let { state } = provider.agent.fold.initial(start)
  for (const item of recording.slice(0, 7))
    state = provider.agent.fold.apply(state, item, context(item)).state
  for (const [seq, sessionUpdate, field, kind] of [
    [8, 'last_turn_summary', 'summary', 'turn-summary'],
    [9, 'session_summary_generated', 'session_summary', 'conversation-summary']
  ] as const) {
    const item = entry(seq, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: { sessionUpdate, [field]: 'Summary' }
      }
    })
    const next = provider.agent.fold.apply(state, item, context(item))
    state = next.state
    expect(next.out).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          type: 'notice',
          kind,
          message: 'Summary'
        })
      })
    )
  }
})

test('a replaced host keeps the late summary on the ended turn', () => {
  let { state, out } = provider.agent.fold.initial(start)
  const emptySocket = (): ToolSocketState => ({ decoders: {}, calls: {} })
  let body: {
    sessionId: string | null
    endedTurnId: string | null
    socket: ToolSocketState
  } | null = null
  for (const item of recording.slice(0, 7)) {
    const next = provider.agent.fold.apply(state, item, context(item))
    state = next.state
    out = next.out
    const ended = out.find(item => item.type === 'turn-ended' && item.settled)
    if (ended?.type === 'turn-ended' && ended.settled) body = ended.body
  }
  expect(body).toEqual({
    sessionId: 'vendor-1',
    endedTurnId: 'hello',
    socket: {
      ...emptySocket(),
      selected: { hash: 'none', tools: [] }
    }
  })
  const replaced = provider.agent.fold.initial({
    ...start,
    mode: 'continue',
    body: body ?? {
      sessionId: null,
      endedTurnId: null,
      socket: emptySocket()
    }
  })
  const summary = recording[7]
  if (summary === undefined) throw new Error('missing summary')
  const late = provider.agent.fold.apply(
    replaced.state,
    summary,
    context(summary)
  )
  expect(project(late.out)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'notice', turnId: 'hello' })
    ])
  )
  expect(project(late.out).some(item => item.type === 'turn-started')).toBe(
    false
  )
  expect(replaced.out).toEqual([])
})
