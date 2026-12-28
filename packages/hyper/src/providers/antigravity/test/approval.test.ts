import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry,
  RequestId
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

/** A provider with a turn open, so approvals have a turn to belong to. */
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
        id: 'command/c1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    2
  )
  state = provider.agent.fold.apply(state, prompt.entry, prompt.ctx).state
  return { provider, state }
}

const asking = {
  jsonrpc: '2.0',
  id: 'agy-7',
  method: 'session/request_permission',
  params: {
    sessionId: 'v1',
    toolCall: {
      toolCallId: 'tool-7',
      kind: 'execute',
      title: 'Run tests',
      rawInput: { CommandLine: 'npm test' }
    },
    options: [
      { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
      { optionId: 'reject', kind: 'reject_once', name: 'Deny' },
      { optionId: 'always', kind: 'allow_always', name: 'Always' }
    ]
  }
}

test("a permission request opens one approval, with every option agy offered and agy's request as it sent it", () => {
  const { provider, state } = open()
  const step = frames('in', [asking], 3)
  const out = provider.agent.fold.apply(state, step.entry, step.ctx).out
  expect(out.filter(item => item.type === 'request-opened')).toHaveLength(1)
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: {
        kind: 'approval',
        origin: { turnId: 'c1', helperId: null, caller: null },
        subject: {
          type: 'approval.requested',
          request: asking,
          toolCallId: 'tool-7',
          subject: { kind: 'command', command: 'npm test' },
          choices: [
            {
              id: 'option-1',
              origin: 'request',
              effect: 'approve',
              scope: 'once'
            },
            {
              id: 'option-2',
              origin: 'request',
              effect: 'decline',
              scope: 'once'
            },
            {
              id: 'option-3',
              origin: 'request',
              effect: 'approve',
              scope: 'saved',
              remembers: 'allow_always'
            }
          ]
        }
      }
    })
  )
  // Hyper publishes approval.requested from the request-opened subject: no second copy.
  expect(out.some(item => item.type === 'event')).toBe(false)
})

test("a consumer response is sent as agy's result, unchanged", () => {
  const { provider, state: start } = open()
  const step = frames('in', [asking], 3)
  const { state, out } = provider.agent.fold.apply(start, step.entry, step.ctx)
  const request = (
    out.find(item => item.type === 'request-opened') as { request: RequestId }
  ).request
  const response = {
    outcome: { outcome: 'selected', optionId: 'always' },
    extra: [1, null]
  }
  const sent = provider.agent.driver.encode(
    state,
    { type: 'answer', request, answer: { response } },
    'a8'
  ) as readonly { bytes: Uint8Array }[]
  expect(JSON.parse(Buffer.from(sent[0]!.bytes).toString())).toEqual({
    jsonrpc: '2.0',
    id: 'agy-7',
    result: response
  })
})

test('a request this provider does not answer opens with no choices, and the consumer answers it', () => {
  const { provider, state } = open()
  const unknown = {
    jsonrpc: '2.0',
    id: 'agy-9',
    method: 'fs/read_text_file',
    params: { path: '/x' }
  }
  const step = frames('in', [unknown], 3)
  const { state: after, out } = provider.agent.fold.apply(
    state,
    step.entry,
    step.ctx
  )
  expect(out.some(item => item.type === 'send')).toBe(false)
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({
        kind: 'approval',
        subject: expect.objectContaining({
          type: 'approval.requested',
          request: unknown,
          subject: { kind: 'other', title: 'fs/read_text_file' },
          choices: []
        })
      })
    })
  )
  const request = (
    out.find(item => item.type === 'request-opened') as { request: RequestId }
  ).request
  const sent = provider.agent.driver.encode(
    after,
    { type: 'answer', request, answer: { response: { content: 'hi' } } },
    'a7'
  ) as readonly { bytes: Uint8Array }[]
  expect(JSON.parse(Buffer.from(sent[0]!.bytes).toString())).toEqual({
    jsonrpc: '2.0',
    id: 'agy-9',
    result: { content: 'hi' }
  })
})
