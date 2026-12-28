import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { antigravity } from '../index.js'

/**
 * A host replaced between turns: the agent is still running, so the tools it
 * declared at the start still apply, and a call agy makes for one of them is
 * the socket's to show, not a second tool event.
 */

const incarnation = 'replaced' as Incarnation
const connection = 'stdio#0' as ConnectionId
const tools = {
  name: 'standard_host',
  hash: 'h',
  tools: [
    {
      name: 'read_host_word',
      schemaVersion: 1,
      description: 'Read',
      inputSchema: {}
    }
  ]
}

const frames = (dir: 'in' | 'out', list: readonly unknown[], seq: number) => {
  const entry: RecordEntry = {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(list.map(item => `${JSON.stringify(item)}\n`).join('')),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
  return { entry, ctx }
}

const settings = { model: 'gemini-4-carbon', settings: { effort: 'medium' } }

test("after a host is replaced between turns, agy's call for a consumer tool is raw, not a second tool event", () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  const body = {
    vendorSessionId: 'v1',
    settings,
    socket: { decoders: {}, calls: {} }
  }
  const resumed = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools,
    body
  })
  const sent = frames(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/t1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    1
  )
  const started = provider.agent.fold.apply(resumed.state, sent.entry, sent.ctx)
  const call = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'agy-1',
        kind: 'other',
        name: 'mcp_standard_host_read_host_word',
        rawInput: {}
      }
    }
  }
  const seen = frames('in', [call], 2)
  const out = provider.agent.fold.apply(started.state, seen.entry, seen.ctx).out
  expect(
    out.some(
      item =>
        item.type === 'event' &&
        (item.event as { type?: string }).type === 'tool.started'
    )
  ).toBe(false)
  expect(out).toContainEqual(
    expect.objectContaining({ type: 'raw', frame: call })
  )
})
