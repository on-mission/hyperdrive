import { expect, test } from 'vitest'
import type { DeclaredToolSet, SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldOutput } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })

const declared: DeclaredToolSet = {
  name: 'app',
  hash: 'app',
  tools: [
    {
      name: 'send_word',
      description: 'Send a word',
      schemaVersion: 1,
      inputSchema: { type: 'object', properties: {} }
    }
  ]
}

const entry = (
  seq: number,
  dir: 'in' | 'out',
  value: unknown
): RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

type GrokState = ReturnType<typeof provider.agent.fold.initial>['state']

const apply = (state: GrokState, item: RecordEntry) =>
  provider.agent.fold.apply(state, item, {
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

const toolEvents = (
  out: readonly FoldOutput<Body>[]
): Array<Record<string, unknown>> =>
  out.flatMap(item =>
    item.type === 'event' &&
    (item.event['type'] === 'tool.started' ||
      item.event['type'] === 'tool.completed')
      ? [item.event]
      : []
  )

const open = () => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: declared
  })
  state = apply(
    state,
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'initialize',
      method: 'initialize',
      params: { _meta: { hyperOwnTurns: true } }
    })
  ).state
  state = apply(
    state,
    entry(1, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  ).state
  state = apply(
    state,
    entry(2, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: { cwd: '/work', mcpServers: [] }
    })
  ).state
  state = apply(
    state,
    entry(2, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  ).state
  state = apply(
    state,
    entry(3, 'out', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      method: 'session/prompt',
      params: {}
    })
  ).state
  return state
}

const incoming = (seq: number, value: unknown) => entry(seq, 'in', value)

test('a use_tool host call closes when Grok reports the host tool finished', () => {
  const id = 'call-f359116d-6602-4248-93a5-77dce3901a07-94'
  const state = open()
  const started = apply(
    state,
    incoming(4, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'use_tool',
          rawInput: { file: '/tmp/call.json' },
          _meta: { 'x.ai/tool': { name: 'use_tool', kind: 'use_tool' } }
        }
      }
    })
  )
  expect(toolEvents(started.out)).toEqual([
    expect.objectContaining({
      type: 'tool.started',
      toolCallId: id,
      name: 'use_tool',
      kind: 'mcp'
    })
  ])
  const named = apply(
    started.state,
    incoming(5, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          kind: 'other',
          title: 'app__send_word',
          rawInput: {
            variant: 'UseTool',
            tool_name: 'app__send_word',
            tool_input: { text: 'hello' }
          }
        }
      }
    })
  )
  expect(toolEvents(named.out)).toEqual([])
  const done = apply(
    named.state,
    incoming(6, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          rawOutput: {
            type: 'MCP',
            tool_name: 'send_word',
            server_name: 'app',
            output: { OkayOutput: '{"ok":true}' }
          }
        }
      }
    })
  )
  expect(toolEvents(done.out)).toEqual([
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: id,
      status: 'completed',
      output: '',
      turnId: 'c1'
    })
  ])
  const again = apply(
    done.state,
    incoming(7, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          rawOutput: {
            type: 'MCP',
            tool_name: 'send_word',
            server_name: 'app',
            output: { OkayOutput: '{"ok":true}' }
          }
        }
      }
    })
  )
  expect(toolEvents(again.out)).toEqual([])
})

test('a monitor stays open through a tick and a running notice, then closes on task_completed', () => {
  const id = 'call-1279f8ab-a3e7-40d2-95d8-30d80061c9a4-49'
  const file = `/tmp/terminal/monitor-${id}.log`
  let state = open()
  state = apply(
    state,
    incoming(4, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'monitor',
          rawInput: { command: 'echo hi', variant: 'monitor' },
          _meta: { 'x.ai/tool': { name: 'monitor', kind: 'execute' } }
        }
      }
    })
  ).state
  const tick = apply(
    state,
    incoming(5, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
          title: 'monitor',
          rawOutput: {
            type: 'monitor',
            exit_code: 0,
            output: 'monitor started (task t-1)'
          }
        }
      }
    })
  )
  expect(toolEvents(tick.out)).toEqual([])
  const running = apply(
    tick.state,
    incoming(6, {
      jsonrpc: '2.0',
      method: '_x.ai/session_notification',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'background_tasks',
          tasks: [
            {
              kind: 'monitor',
              status: 'running',
              output_file: file,
              task_id: '69055282-7968-41f5-b54a-b47918334ca6'
            }
          ]
        }
      }
    })
  )
  expect(toolEvents(running.out)).toEqual([])
  const ended = apply(
    running.state,
    incoming(7, {
      jsonrpc: '2.0',
      method: '_x.ai/task_completed',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'task_completed',
          task_snapshot: {
            task_id: '69055282-7968-41f5-b54a-b47918334ca6',
            kind: 'monitor',
            completed: true,
            exit_code: 0,
            signal: null,
            output: 'DONE',
            output_file: file
          }
        }
      }
    })
  )
  expect(toolEvents(ended.out)).toEqual([
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: id,
      status: 'completed',
      output: 'DONE',
      exitCode: 0,
      turnId: 'c1'
    })
  ])
})

test('a killed monitor closes as failed from background_tasks, and a running one stays open', () => {
  const killed = 'call-1a4ddbfb-d2d4-4118-ac80-a1129d30deaf-24'
  const live = 'call-still-running'
  let state = open()
  for (const id of [killed, live]) {
    state = apply(
      state,
      incoming(4, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'vendor-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: 'monitor',
            rawInput: { command: 'echo hi', variant: 'monitor' }
          }
        }
      })
    ).state
  }
  const noticed = apply(
    state,
    incoming(5, {
      jsonrpc: '2.0',
      method: '_x.ai/session_notification',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'background_tasks',
          tasks: [
            {
              kind: 'monitor',
              status: 'failed',
              signal: 'killed',
              ended_at: '2026-12-27T09:29:11.140463+00:00',
              output_file: `/tmp/terminal/monitor-${killed}.log`
            },
            {
              kind: 'monitor',
              status: 'running',
              output_file: `/tmp/terminal/monitor-${live}.log`
            }
          ]
        }
      }
    })
  )
  expect(toolEvents(noticed.out)).toEqual([
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: killed,
      status: 'failed',
      turnId: 'c1'
    })
  ])
})
