import { expect, test } from 'vitest'
import type { JsonValue } from '../../../events/json.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { grok } from '../index.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })
const turnId = 'c1'
const kept = new Set(['tool.started', 'tool.output', 'tool.completed', 'plan'])

const update = (body: JsonValue): JsonValue => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 'vendor-1', update: body }
})

const call = (
  id: string,
  name: string,
  kind: string,
  rawInput: JsonValue
): JsonValue =>
  update({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: name,
    rawInput,
    _meta: { 'x.ai/tool': { name, kind } }
  })

const diff =
  'diff --git a/note.txt b/note.txt\n--- a/note.txt\n+++ b/note.txt\n@@ -1 +1 @@\n-a\n+b\n'
const brokenDiff = 'diff --git a/note.txt b/note.txt\n\u0000'
const image = Buffer.from('hi').toString('base64')

const frames: JsonValue[] = [
  call('cmd', 'run_terminal_command', 'execute', { command: 'cat note.txt' }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'cmd',
    status: 'in_progress',
    rawOutput: { output_for_prompt: 'JU' }
  }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'cmd',
    status: 'completed',
    rawOutput: { output_for_prompt: 'JUNIPER\n', exit_code: 0 }
  }),
  call('edit', 'search_replace', 'edit', { path: 'note.txt' }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'edit',
    status: 'completed',
    content: [
      {
        type: 'diff',
        path: 'note.txt',
        oldText: 'a',
        newText: 'b',
        patch: diff
      },
      {
        type: 'content',
        content: {
          type: 'image',
          data: image,
          mimeType: 'image/png'
        }
      },
      {
        type: 'resource_link',
        uri: 'file:///work/note.txt',
        name: 'note'
      }
    ]
  }),
  call('mcp', 'use_tool', 'mcp', {
    tool_name: 'o6ping__ping',
    arguments: { n: 1 }
  }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'mcp',
    status: 'completed',
    rawOutput: { type: 'MCP', output: 'pong' }
  }),
  call('web', 'web_search', 'web_search', { query: 'juniper' }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'web',
    status: 'completed',
    rawOutput: {
      action: { sources: [{ url: 'https://example.test/juniper' }] }
    }
  }),
  call('todo', 'todo_write', 'other', {
    todos: [{ content: 'check', status: 'pending' }]
  }),
  update({
    sessionUpdate: 'plan',
    planId: 'p1',
    entries: [{ content: 'read', status: 'pending', priority: 'high' }]
  })
]

const entry = (
  seq: number,
  value: JsonValue,
  dir: 'in' | 'out' = 'in'
): RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const context = (item: RecordEntry): FoldContext => ({
  incarnation,
  startByte: 0,
  anchorAt: byteOffset => ({
    incarnation,
    connection,
    dir: 'in',
    seq: item.stamp.seq,
    byteOffset
  })
})

const normalize = (events: readonly Record<string, unknown>[]) =>
  events
    .filter(event => kept.has(String(event['type'])))
    .map(({ sessionId: _sessionId, helperId: _helperId, ...event }) => event)

const fold = (items: readonly JsonValue[]) => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'hyper-session' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const apply = (item: RecordEntry) => {
    const next = provider.agent.fold.apply(state, item, context(item))
    state = next.state
    return next.out
  }
  apply(entry(1, { jsonrpc: '2.0', id: 'initialize', result: {} }))
  apply(
    entry(2, {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  )
  apply(
    entry(
      3,
      {
        jsonrpc: '2.0',
        id: `command/${turnId}/0`,
        method: 'session/prompt',
        params: {}
      },
      'out'
    )
  )
  return normalize(
    items.flatMap((frame, index) =>
      apply(entry(index + 4, frame)).flatMap(output =>
        output.type === 'event' || output.type === 'final' ? [output.event] : []
      )
    )
  )
}

test('the tool turn emits its commands, edits and plan in order', () => {
  expect(fold(frames)).toMatchInlineSnapshot(`
    [
      {
        "input": "{"command":"cat note.txt"}",
        "itemId": "cmd",
        "kind": "command",
        "name": "run_terminal_command",
        "subject": "cat note.txt",
        "toolCallId": "cmd",
        "turnId": "c1",
        "type": "tool.started",
      },
      {
        "itemId": "cmd",
        "text": "JU",
        "toolCallId": "cmd",
        "turnId": "c1",
        "type": "tool.output",
      },
      {
        "exitCode": 0,
        "itemId": "cmd",
        "output": "JUNIPER
    ",
        "status": "completed",
        "toolCallId": "cmd",
        "turnId": "c1",
        "type": "tool.completed",
      },
      {
        "input": "{"path":"note.txt"}",
        "itemId": "edit",
        "kind": "file-change",
        "name": "search_replace",
        "subject": "note.txt",
        "toolCallId": "edit",
        "turnId": "c1",
        "type": "tool.started",
      },
      {
        "changes": [
          {
            "after": "b",
            "before": "a",
            "diff": "diff --git a/note.txt b/note.txt
    --- a/note.txt
    +++ b/note.txt
    @@ -1 +1 @@
    -a
    +b
    ",
            "kind": "update",
            "path": "note.txt",
          },
        ],
        "images": [
          {
            "data": "aGk=",
            "mediaType": "image/png",
          },
        ],
        "itemId": "edit",
        "output": "",
        "resources": [
          {
            "name": "note",
            "uri": "file:///work/note.txt",
          },
        ],
        "status": "completed",
        "toolCallId": "edit",
        "turnId": "c1",
        "type": "tool.completed",
      },
      {
        "input": "{"n":1}",
        "itemId": "mcp",
        "kind": "mcp",
        "name": "o6ping/ping",
        "toolCallId": "mcp",
        "turnId": "c1",
        "type": "tool.started",
      },
      {
        "itemId": "mcp",
        "output": "pong",
        "status": "completed",
        "toolCallId": "mcp",
        "turnId": "c1",
        "type": "tool.completed",
      },
      {
        "input": "{"query":"juniper"}",
        "itemId": "web",
        "kind": "web-search",
        "name": "web_search",
        "subject": "juniper",
        "toolCallId": "web",
        "turnId": "c1",
        "type": "tool.started",
      },
      {
        "hits": [
          {
            "url": "https://example.test/juniper",
          },
        ],
        "itemId": "web",
        "output": "",
        "status": "completed",
        "toolCallId": "web",
        "turnId": "c1",
        "type": "tool.completed",
      },
      {
        "input": "{"todos":[{"content":"check","status":"pending"}]}",
        "itemId": "todo",
        "kind": "other",
        "name": "todo_write",
        "toolCallId": "todo",
        "turnId": "c1",
        "type": "tool.started",
      },
      {
        "planId": "hyper:todos:root:hyper-session",
        "state": "snapshot",
        "steps": [
          {
            "status": "pending",
            "text": "check",
          },
        ],
        "turnId": "c1",
        "type": "plan",
      },
      {
        "planId": "hyper:plan:hyper-session#p1",
        "state": "snapshot",
        "steps": [
          {
            "priority": "high",
            "status": "pending",
            "text": "read",
          },
        ],
        "turnId": "c1",
        "type": "plan",
      },
    ]
  `)
})

test('a cancelled command keeps Grok’s output', () => {
  const items = [
    call('cmd', 'run_terminal_command', 'execute', { command: 'sleep 1' }),
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd',
      status: 'cancelled'
    })
  ]
  const ours = fold(items).find(event => event['type'] === 'tool.completed')
  expect(ours).toMatchObject({ status: 'stopped', output: '' })
})

test('a tool event carries the diff and image exactly as sent', () => {
  const items = [
    call('edit', 'search_replace', 'edit', { path: 'note.txt' }),
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit',
      status: 'completed',
      content: [
        {
          type: 'diff',
          path: 'note.txt',
          oldText: 'a',
          newText: 'b',
          patch: brokenDiff
        },
        {
          type: 'content',
          content: {
            type: 'image',
            data: 'data:image/png,not-base64',
            mimeType: 'image/png'
          }
        }
      ]
    })
  ]
  const ours = fold(items).find(event => event['type'] === 'tool.completed')
  expect(ours).toMatchObject({
    changes: [{ path: 'note.txt', diff: brokenDiff }],
    images: [{ data: 'data:image/png,not-base64', mediaType: 'image/png' }]
  })
})
