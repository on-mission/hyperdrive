import { expect, test } from 'vitest'
import type { DeclaredToolSet } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { opId } from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { ToolSocket } from '../../tool-socket.js'

const incarnation = 'live-tools' as Incarnation
const connection = 'hyper-tools#1' as ConnectionId
const tools = (name: string): DeclaredToolSet => ({
  name: 'acme',
  hash: name,
  tools: [
    {
      name,
      description: name,
      schemaVersion: 1,
      inputSchema: { type: 'object', properties: {} }
    }
  ]
})
const record = (
  seq: number,
  value: unknown
): { entry: RecordEntry; context: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(value)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  context: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
})
const origin = { turnId: 'turn', helperId: null, caller: null }
const decode = (out: ReturnType<typeof ToolSocket.apply>) => {
  const item = out.find(item => item.type === 'send')
  if (item?.type !== 'send') throw new Error('missing send')
  return JSON.parse(Buffer.from(item.bytes).toString())
}

test('a recorded replacement notifies live clients and preserves an admitted removed call', () => {
  const state = ToolSocket.initial({ listChanged: true })
  const old = tools('alpha')
  const init = record(1, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {}
  })
  ToolSocket.apply(state, old, origin, init.entry, init.context)
  const call = record(2, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'alpha', arguments: {} }
  })
  const pending = ToolSocket.apply(
    state,
    old,
    origin,
    call.entry,
    call.context
  ).find(item => item.type === 'request-opened')
  if (pending?.type !== 'request-opened') throw new Error('missing request')
  const before = structuredClone(state)
  const changed = tools('beta')
  const notifications = ToolSocket.install(state, changed, 'change-1')
  expect(decode(notifications)).toEqual({
    jsonrpc: '2.0',
    method: 'notifications/tools/list_changed'
  })
  expect(ToolSocket.install(before, changed, 'change-1')).toEqual(notifications)
  ;(changed.tools[0] as { description: string }).description = 'mutated'
  const list = record(3, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/list',
    params: {}
  })
  expect(
    decode(ToolSocket.apply(state, old, origin, list.entry, list.context))
      .result.tools
  ).toEqual([
    {
      name: 'beta',
      description: 'beta',
      inputSchema: { type: 'object', properties: {} }
    }
  ])
  const removed = record(4, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'alpha', arguments: {} }
  })
  expect(
    decode(ToolSocket.apply(state, old, origin, removed.entry, removed.context))
      .error
  ).toEqual({ code: -32602, message: 'Unknown tool: alpha' })
  const reply = ToolSocket.encode(state, {
    type: 'tool-result',
    request: pending.request,
    result: { text: 'finished', failed: false }
  })
  expect(reply).toHaveLength(1)
  expect(
    JSON.parse(Buffer.from(reply![0]!.bytes).toString()).result.content[0].text
  ).toBe('finished')
  const operation = opId.command(incarnation, pending.request, 0)
  const written: RecordEntry = {
    kind: 'bytes',
    dir: 'out',
    connection,
    opId: operation,
    bytes: reply![0]!.bytes,
    stamp: { seq: 4, wallMs: 4, monoMs: 4, formatVersion: 1 }
  }
  ToolSocket.apply(state, old, origin, written, list.context)
  const receipt: RecordEntry = {
    kind: 'write-outcome',
    opId: operation,
    attemptSeq: 4,
    outcome: 'written',
    stamp: { seq: 5, wallMs: 5, monoMs: 5, formatVersion: 1 }
  }
  const settled = ToolSocket.apply(state, old, origin, receipt, list.context)
  expect(settled).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        status: 'completed',
        output: 'finished'
      })
    })
  )
  expect(ToolSocket.apply(state, old, origin, receipt, list.context)).toEqual(
    []
  )
  const closed: RecordEntry = {
    kind: 'connection-closed',
    connection,
    stamp: { seq: 6, wallMs: 6, monoMs: 6, formatVersion: 1 }
  }
  ToolSocket.apply(state, old, origin, closed, list.context)
  expect(ToolSocket.install(state, tools('gamma'), 'change-2')).toEqual([])
})
