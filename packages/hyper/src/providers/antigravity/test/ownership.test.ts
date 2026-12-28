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
const folder = '/tmp/antigravity-ownership-test'
const settings = { model: 'gemini-4-carbon', settings: { effort: 'medium' } }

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

/** A started session with agy's session open. */
const ready = () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder,
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  })
  for (const [seq, frame] of [
    [
      0,
      {
        jsonrpc: '2.0',
        id: 'initialize',
        result: { agentInfo: { version: '1.5.22' } }
      }
    ],
    [1, { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }]
  ] as const) {
    const made = entry('in', [frame], seq)
    state = provider.agent.fold.apply(state, made.entry, made.ctx).state
  }
  return { provider, state }
}

/** One record applied to the fold, with the state and output it gave. */
const step = (
  provider: ReturnType<typeof ready>['provider'],
  state: ReturnType<typeof ready>['state'],
  dir: 'in' | 'out',
  frames: readonly unknown[],
  seq: number
) => {
  const next = entry(dir, frames, seq)
  return provider.agent.fold.apply(state, next.entry, next.ctx)
}

const prompt = (commandId: string) => ({
  jsonrpc: '2.0',
  id: `command/${commandId}/0`,
  method: 'session/prompt',
  params: {}
})
const answer = (
  commandId: string,
  result: unknown = { stopReason: 'end_turn' }
) => ({
  jsonrpc: '2.0',
  id: `command/${commandId}/0`,
  result
})
const update = (value: unknown) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { update: value }
})

const toolCall = (toolCallId: string) =>
  update({
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'run_command',
    title: 'run',
    kind: 'execute',
    status: 'pending',
    rawInput: { command: 'echo ok' }
  })
const toolDone = (toolCallId: string, status = 'completed') =>
  update({ sessionUpdate: 'tool_call_update', toolCallId, status, content: [] })

/** Every event the fold output, with its type and turn. */
const events = (out: readonly { type: string; event?: unknown }[]) =>
  out
    .filter(item => item.type === 'event' || item.type === 'final')
    .map(
      item =>
        item.event as {
          type: string
          turnId?: string
          toolCallId?: string
          text?: string
        }
    )

test('a late tool update for an ended turn never completes a tool of the running turn', () => {
  const { provider, state: start } = ready()
  let seq = 2
  let { state } = step(provider, start, 'out', [prompt('c1')], seq++)
  state = step(provider, state, 'in', [toolCall('tc1')], seq++).state
  state = step(provider, state, 'in', [answer('c1')], seq++).state
  // Turn c1 has ended. Its tool's completion arrives while c2 is running.
  state = step(provider, state, 'out', [prompt('c2')], seq++).state
  const late = step(provider, state, 'in', [toolDone('tc1')], seq++)
  expect(
    events(late.out).filter(
      event => event.toolCallId === 'tc1' && event.turnId === 'c2'
    )
  ).toEqual([])
})

test('a repeated terminal update for a tool completes it once', () => {
  const { provider, state: start } = ready()
  let seq = 2
  let { state } = step(provider, start, 'out', [prompt('c3')], seq++)
  state = step(provider, state, 'in', [toolCall('tc2')], seq++).state
  const first = step(provider, state, 'in', [toolDone('tc2')], seq++)
  const again = step(provider, first.state, 'in', [toolDone('tc2')], seq++)
  const completed = [...events(first.out), ...events(again.out)].filter(
    event => event.type === 'tool.completed' && event.toolCallId === 'tc2'
  )
  expect(completed).toHaveLength(1)
})

test('a call still open when its turn ends completes on that turn, once', () => {
  const { provider, state: start } = ready()
  let seq = 2
  const out: { type: string; event?: unknown }[] = []
  let state = start
  const run = (dir: 'in' | 'out', frames: unknown[]) => {
    const next = step(provider, state, dir, frames, seq++)
    out.push(...next.out)
    state = next.state
  }
  run('out', [prompt('c6')])
  run('in', [toolCall('tc6')])
  run('in', [answer('c6')])
  // The turn has ended with tc6 still running; its completion is the next frame.
  run('in', [toolDone('tc6')])
  run('in', [toolDone('tc6')])
  const completed = events(out).filter(
    event => event.type === 'tool.completed' && event.toolCallId === 'tc6'
  )
  expect(completed.map(event => event.turnId)).toEqual(['c6'])
})

test('an open call of an ended turn is saved in its turn end, so a reattach still completes it on that turn', () => {
  const { provider, state: start } = ready()
  let seq = 2
  const turnEnd = (() => {
    const sent = step(provider, start, 'out', [prompt('c6')], seq++)
    const open = step(provider, sent.state, 'in', [toolCall('tc6')], seq++)
    return step(provider, open.state, 'in', [answer('c6')], seq++)
  })()
  const ended = turnEnd.out.find(
    item => item.type === 'turn-ended' && item.settled === true
  )
  if (ended?.type !== 'turn-ended' || ended.settled !== true)
    throw new Error('expected a settled turn end')
  const reattached = provider.agent.fold.initial({
    mode: 'continue',
    folder,
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' },
    body: ended.body
  } as never).state
  const late = step(provider, reattached, 'in', [toolDone('tc6')], seq++)
  expect(
    events(late.out).filter(
      event => event.type === 'tool.completed' && event.toolCallId === 'tc6'
    )
  ).toEqual([expect.objectContaining({ turnId: 'c6' })])
})
