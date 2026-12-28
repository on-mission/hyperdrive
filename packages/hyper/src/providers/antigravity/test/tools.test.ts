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

/** A provider with one turn open, ready to receive its updates. */
const open = () => {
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
    [1, { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }],
    [2, { jsonrpc: '2.0', method: 'x' }]
  ] as const) {
    const step = frames('in', [frame], seq)
    state = provider.agent.fold.apply(state, step.entry, step.ctx).state
  }
  const prompt = frames(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    3
  )
  state = provider.agent.fold.apply(state, prompt.entry, prompt.ctx).state
  return { provider, state }
}

const update = (update: unknown) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 'v1', update }
})

test('an edit completes with its diff as the file change, and no text is dropped', () => {
  const { provider, state: opened } = open()
  // agy starts the call before it updates it.
  const state = provider.agent.fold.apply(
    opened,
    frames(
      'in',
      [
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 't2',
          kind: 'edit',
          status: 'pending'
        })
      ],
      3
    ).entry,
    frames(
      'in',
      [
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 't2',
          kind: 'edit',
          status: 'pending'
        })
      ],
      3
    ).ctx
  ).state
  const step = frames(
    'in',
    [
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't2',
        kind: 'edit',
        status: 'completed',
        content: [
          { type: 'diff', path: '/tmp/a.txt', oldText: 'old', newText: 'new' }
        ]
      })
    ],
    4
  )
  const out = provider.agent.fold.apply(state, step.entry, step.ctx).out
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        toolCallId: 't2',
        status: 'completed',
        changes: [
          { path: '/tmp/a.txt', kind: 'update', before: 'old', after: 'new' }
        ]
      })
    })
  )
})

test("a failed call ends failed, carrying agy's own output text", () => {
  const { provider, state: opened } = open()
  // agy starts the call before it updates it.
  const state = provider.agent.fold.apply(
    opened,
    frames(
      'in',
      [
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 't3',
          status: 'pending'
        })
      ],
      3
    ).entry,
    frames(
      'in',
      [
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 't3',
          status: 'pending'
        })
      ],
      3
    ).ctx
  ).state
  const step = frames(
    'in',
    [
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't3',
        status: 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: 'exit 2' } }
        ]
      })
    ],
    4
  )
  expect(
    provider.agent.fold.apply(state, step.entry, step.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        status: 'failed',
        output: 'exit 2'
      })
    })
  )
})

test('a call agy reports once, already finished, starts and completes', () => {
  const { provider, state } = open()
  // Shaped like a live update_steps call: one tool_call frame, never updated.
  const step = frames(
    'in',
    [
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_7581710423526441505',
        name: 'update_steps',
        args: { steps: [{ status: 'done', title: 'Rebase' }] },
        status: 'completed',
        kind: 'other',
        title: 'Run update_steps',
        rawInput: { steps: [{ status: 'done', title: 'Rebase' }] }
      })
    ],
    4
  )
  const events = provider.agent.fold
    .apply(state, step.entry, step.ctx)
    .out.flatMap(item => (item.type === 'event' ? [item.event] : []))
  expect(events.filter(event => event.type.startsWith('tool.'))).toEqual([
    expect.objectContaining({
      type: 'tool.started',
      toolCallId: 'call_7581710423526441505',
      name: 'update_steps'
    }),
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'call_7581710423526441505',
      status: 'completed'
    })
  ])
})
