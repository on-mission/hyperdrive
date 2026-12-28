import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

// Frame order as Grok 1.0.116 sent it: a prompt queued behind a running one
// is queued under the `_meta.promptId` it carries, the next prompt's queue
// notice comes before the previous prompt's reply, and every frame of a
// turn, its `turn_completed` and its reply name that id.

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })
const session = 'vendor-1'

type GrokState = ReturnType<typeof provider.agent.fold.initial>['state']

const run = (frames: readonly ['in' | 'out', unknown][]) => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const out: FoldOutput<Body>[] = []
  const all: ['in' | 'out', unknown][] = [
    [
      'out',
      {
        jsonrpc: '2.0',
        id: 'initialize',
        method: 'initialize',
        params: { _meta: { hyperOwnTurns: true } }
      }
    ],
    ['in', { jsonrpc: '2.0', id: 'initialize', result: {} }],
    [
      'out',
      {
        jsonrpc: '2.0',
        id: 'session',
        method: 'session/new',
        params: { cwd: '/work', mcpServers: [] }
      }
    ],
    ['in', { jsonrpc: '2.0', id: 'session', result: { sessionId: session } }],
    ...frames
  ]
  for (const [seq, [dir, value]] of all.entries()) {
    const item: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(value)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const context: FoldContext = {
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
    const next = provider.agent.fold.apply(state, item, context)
    state = next.state
    out.push(...next.out)
  }
  return { state: state as GrokState, out }
}

const prompt = (commandId: string, chosen = true): ['out', unknown] => [
  'out',
  {
    jsonrpc: '2.0',
    id: `command/${commandId}/0`,
    method: 'session/prompt',
    params: {
      sessionId: session,
      prompt: [{ type: 'text', text: commandId }],
      ...(chosen ? { _meta: { promptId: commandId } } : {})
    }
  }
]

const queue = (running: string | null, waiting: string[]): ['in', unknown] => [
  'in',
  {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: session,
      entries: waiting.map((id, position) => ({
        id,
        kind: 'prompt',
        position
      })),
      ...(running === null
        ? {}
        : { runningPromptId: running, runningKind: 'prompt' })
    }
  }
]

const words = (prompt: string, text: string): ['in', unknown] => [
  'in',
  {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: session,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text }
      },
      _meta: { promptId: prompt }
    }
  }
]

const tool = (prompt: string): ['in', unknown] => [
  'in',
  {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: session,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `call-${prompt}`,
        title: 'read_file',
        status: 'completed'
      },
      _meta: { promptId: prompt }
    }
  }
]

const completed = (prompt: string): ['in', unknown] => [
  'in',
  {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: {
      sessionId: session,
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: prompt,
        stop_reason: 'end_turn'
      }
    }
  }
]

const reply = (commandId: string, prompt = commandId): ['in', unknown] => [
  'in',
  {
    jsonrpc: '2.0',
    id: `command/${commandId}/0`,
    result: { stopReason: 'end_turn', _meta: { promptId: prompt } }
  }
]

const starts = (out: readonly FoldOutput<Body>[]) =>
  out.flatMap(item => (item.type === 'turn-started' ? [item] : []))

const ends = (out: readonly FoldOutput<Body>[]) =>
  out.flatMap(item =>
    item.type === 'turn-ended' ? [[item.turnId, item.settled]] : []
  )

type Seen = { type: string; turnId?: string; text?: string; outcome?: string }

const events = (out: readonly FoldOutput<Body>[]): Seen[] =>
  out.flatMap(item =>
    item.type === 'event' || item.type === 'final'
      ? [item.event as unknown as Seen]
      : []
  )

const said = (out: readonly FoldOutput<Body>[], turnId: string) =>
  events(out)
    .flatMap(event =>
      event.type === 'text.delta' && event.turnId === turnId ? [event.text] : []
    )
    .join('')

test('prompts queued behind a sent turn each open as their command turn', () => {
  const { state, out } = run([
    prompt('a'),
    queue(null, ['a']),
    queue('a', []),
    tool('a'),
    prompt('b'),
    prompt('c'),
    queue('a', ['b', 'c']),
    [
      'out',
      {
        jsonrpc: '2.0',
        id: 'command/s/0',
        method: '_x.ai/interject',
        params: { sessionId: session, text: 'PINEAPPLE', interjectionId: 's' }
      }
    ],
    prompt('d'),
    ['in', { jsonrpc: '2.0', id: 'command/s/0', result: { status: 'queued' } }],
    [
      'in',
      {
        jsonrpc: '2.0',
        method: '_x.ai/session/interjection',
        params: { sessionId: session, text: 'PINEAPPLE', interjectionId: 's' }
      }
    ],
    queue('a', ['b', 'c', 'd']),
    words('a', 'PINEAPPLE'),
    completed('a'),
    queue(null, ['b', 'c', 'd']),
    queue('b', ['c', 'd']),
    reply('a'),
    tool('b'),
    words('b', 'marmalade'),
    completed('b'),
    queue('c', ['d']),
    reply('b'),
    words('c', 'TWO'),
    completed('c'),
    queue('d', []),
    reply('c'),
    words('d', 'FOUR'),
    completed('d'),
    queue(null, []),
    reply('d')
  ])
  expect(starts(out)).toEqual(
    ['a', 'b', 'c', 'd'].map(id => ({
      type: 'turn-started',
      turnId: id,
      commandId: id
    }))
  )
  expect(
    events(out).filter(event => event.type === 'turn.started')
  ).not.toContainEqual(
    expect.objectContaining({ startedBy: expect.anything() })
  )
  expect(
    events(out).flatMap(event =>
      event.type === 'turn.completed' ? [[event.turnId, event.outcome]] : []
    )
  ).toEqual([
    ['a', 'completed'],
    ['b', 'completed'],
    ['c', 'completed'],
    ['d', 'completed']
  ])
  expect(
    events(out).flatMap(event =>
      event.type === 'tool.started' ? [event.turnId] : []
    )
  ).toEqual(['a', 'b'])
  expect(['a', 'b', 'c', 'd'].map(id => said(out, id))).toEqual([
    'PINEAPPLE',
    'marmalade',
    'TWO',
    'FOUR'
  ])
  expect(out).toContainEqual({ type: 'steer-delivered', commandId: 's' })
  // Until nothing is queued, replay has to keep the prompts' writes.
  expect(ends(out)).toEqual([
    ['a', false],
    ['b', false],
    ['c', false],
    ['d', true]
  ])
  expect(state.queued.size).toBe(0)
  expect(state.early).toEqual({})
})

test('two prompts written during a turn Grok started open as their command turns', () => {
  const own = 'task-completed-1'
  const { out } = run([
    queue(own, []),
    words(own, 'done'),
    prompt('b'),
    prompt('c'),
    queue(own, ['b', 'c']),
    completed(own),
    queue('b', ['c']),
    words('b', 'ONE'),
    completed('b'),
    queue('c', []),
    reply('b'),
    words('c', 'TWO'),
    completed('c'),
    queue(null, []),
    reply('c')
  ])
  expect(starts(out)).toEqual([
    { type: 'turn-started', turnId: own },
    { type: 'turn-started', turnId: 'b', commandId: 'b' },
    { type: 'turn-started', turnId: 'c', commandId: 'c' }
  ])
  expect([said(out, own), said(out, 'b'), said(out, 'c')]).toEqual([
    'done',
    'ONE',
    'TWO'
  ])
  expect(ends(out)).toEqual([
    [own, false],
    ['b', false],
    ['c', true]
  ])
})

test('a queued prompt Grok runs under its own id reads as before', () => {
  const { state, out } = run([
    prompt('a'),
    queue('a', []),
    prompt('b'),
    queue('a', ['grok-b']),
    completed('a'),
    queue('grok-b', []),
    reply('a'),
    words('grok-b', 'ONE'),
    completed('grok-b'),
    queue(null, []),
    reply('b', 'grok-b'),
    prompt('c'),
    queue('c', []),
    completed('c'),
    reply('c')
  ])
  expect(starts(out)).toEqual([
    { type: 'turn-started', turnId: 'a', commandId: 'a' },
    { type: 'turn-started', turnId: 'grok-b' },
    { type: 'turn-started', turnId: 'c', commandId: 'c' }
  ])
  expect(state.queued.size).toBe(0)
  // Once that reply has let go of the prompt, a turn settles again.
  expect(ends(out).at(-1)).toEqual(['c', true])
})
