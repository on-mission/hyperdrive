import { expect, test } from 'vitest'
import { logEntrySchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { grok } from '../index.js'

const provider = grok({ clientName: 'Hyper test' })
const incarnation = 'incarnation' as Incarnation
const connection = 'stdio#0' as ConnectionId

const failedTurn = (error: unknown) => {
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'test' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const feed = (seq: number, dir: 'in' | 'out', frame: object) => {
    const entry: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    return provider.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        dir,
        connection,
        seq,
        byteOffset
      })
    }).out
  }
  feed(1, 'out', { jsonrpc: '2.0', id: 'session', method: 'session/new' })
  feed(2, 'in', {
    jsonrpc: '2.0',
    id: 'session',
    result: { sessionId: 'vendor' }
  })
  feed(3, 'out', {
    jsonrpc: '2.0',
    id: 'command/prompt/0',
    method: 'session/prompt'
  })
  const completion = feed(4, 'in', {
    jsonrpc: '2.0',
    id: 'command/prompt/0',
    error
  }).find(item => item.type === 'event' && item.event.type === 'turn.completed')
  if (completion?.type !== 'event') throw new Error('Missing turn completion')
  return logEntrySchema.parse({
    ...completion.event,
    formatVersion: 1,
    id: 'completion',
    sessionId: 'test',
    at: 4
  })
}

test.each([
  {
    error: {
      code: -32603,
      message: 'Internal error',
      data: { http_status: 401, message: 'Sign in again.' }
    },
    kind: 'signed-out',
    vendorCode: -32603,
    message: 'Internal error: Sign in again.',
    resetsAt: null
  },
  {
    error: {
      code: -32603,
      message: 'Internal error',
      data: { http_status: 402, message: 'Balance exhausted.' }
    },
    kind: 'limit-reached',
    vendorCode: -32603,
    message: 'Internal error: Balance exhausted.',
    resetsAt: null
  },
  {
    error: {
      code: -32602,
      message: 'Invalid params',
      data: 'unknown model id'
    },
    kind: 'model-unavailable',
    vendorCode: -32602,
    message: 'Invalid params: unknown model id',
    resetsAt: null
  },
  {
    error: {
      code: -32603,
      message: 'Internal error',
      data: { http_status: 500, message: 'Grok is down.' }
    },
    kind: 'provider-unavailable',
    vendorCode: -32603,
    message: 'Internal error: Grok is down.',
    resetsAt: null
  },
  {
    error: {
      code: -32603,
      message: 'Internal error',
      data: { http_status: 404, message: 'model not found' }
    },
    kind: 'other',
    vendorCode: -32603,
    message: 'Internal error: model not found',
    resetsAt: null
  }
])('a structured Grok error of $kind keeps its own text and code', ({
  error,
  kind,
  vendorCode,
  message,
  resetsAt
}) => {
  const raw = { ...error, unknown: { preserved: true } }
  expect(failedTurn(raw)).toMatchObject({
    error: message,
    failure: { kind, resetsAt, vendorCode, message, provider: 'grok-cli', raw }
  })
})
