import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { DeclaredToolSet, SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { ToolSocket } from '../../tool-socket.js'
import { antigravity } from '../index.js'
import { AntigravityToolName } from '../tool-name.js'

/**
 * The ACP fixture retains the framing and tool names needed by the test.
 * Paths, session IDs, and tool content are examples.
 */

const recorded = readFileSync(
  new URL('./live-host-tool.jsonl', import.meta.url),
  'utf8'
)
  .trim()
  .split('\n')
  .map(
    line =>
      JSON.parse(line) as { dir: 'in' | 'out'; frame: Record<string, unknown> }
  )

const incarnation = 'live-fixtures' as Incarnation
const connection = 'stdio#0' as ConnectionId

const inEntry = (
  seq: number,
  frame: unknown
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: (byteOffset: number) => ({
      incarnation,
      connection,
      dir: 'in' as const,
      seq,
      byteOffset
    })
  }
})

test('the recorded missing-session reply is a conversation that no longer exists', () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  const { state: start } = provider.agent.fold.initial({
    mode: 'resume',
    folder: '/tmp/live-fixtures',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: { model: 'gemini-4-hydrogen', settings: { effort: 'medium' } },
    tools: { tools: [], hash: '' },
    resume: { vendorSessionId: '00000000-0000-4000-8000-000000000001' }
  } as never)
  // The fold matches replies by the id it sent, so the recorded error is replayed under that id.
  const init = inEntry(0, {
    jsonrpc: '2.0',
    id: 'initialize',
    result: { agentInfo: { version: '1.6.0' } }
  })
  const afterInit = provider.agent.fold.apply(start, init.entry, init.ctx)
  const missing = recorded.find(
    line => line.dir === 'in' && line.frame['id'] === 2 && 'error' in line.frame
  )
  if (missing === undefined)
    throw new Error('the recording has no missing-session reply')
  const loaded = inEntry(1, {
    jsonrpc: '2.0',
    id: 'session/load',
    error: missing.frame['error']
  })
  const out = provider.agent.fold.apply(
    afterInit.state,
    loaded.entry,
    loaded.ctx
  ).out
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'resume-status',
      status: 'missing',
      failure: expect.objectContaining({ kind: 'conversation-missing' })
    })
  )
})

test('the recorded host-tool call is recognized as the consumer tool it is', () => {
  const tools: DeclaredToolSet = {
    name: 'acme',
    hash: 'read',
    tools: [
      {
        name: 'read_word',
        description: 'Read a word',
        schemaVersion: 1,
        inputSchema: { type: 'object', properties: {} }
      }
    ]
  }
  const call = recorded.find(
    line =>
      line.dir === 'in' &&
      JSON.stringify(line.frame).includes('"sessionUpdate":"tool_call"') &&
      JSON.stringify(line.frame).includes('mcp_acme_read_word')
  )
  if (call === undefined) throw new Error('the recording has no host-tool call')
  const name = (call.frame['params'] as { update: { name: string } }).update
    .name
  expect(name).toBe('mcp_acme_read_word')
  expect(ToolSocket.ownsTool(tools, name, AntigravityToolName.mcp)).toBe(true)
  expect(
    AntigravityToolName.hostTool(name, {
      server: 'acme',
      selected: ['read_word']
    })
  ).toBe('read_word')
})
