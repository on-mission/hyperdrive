import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/projection/tool-events.json', import.meta.url),
    'utf8'
  )
) as { cases: { name: string; frames: unknown[]; events: unknown[] }[] }

const replay = () => {
  const bundle = claude({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const keeper = new FakeKeeper()
  const feed = (message: unknown) => {
    keeper.inbound(`${JSON.stringify({ kind: 'message', message })}\n`)
    const entry = keeper.record.at(-1)
    if (entry?.kind !== 'bytes') throw new Error('missing frame')
    return bundle.agent.fold
      .apply(state, entry, {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset =>
          ({
            incarnation,
            connection: stdio,
            dir: 'in',
            seq: entry.stamp.seq,
            byteOffset
          }) satisfies MessageAnchor
      })
      .out.flatMap(output =>
        output.type === 'event' || output.type === 'final' ? [output.event] : []
      )
  }
  return { state, feed }
}

test.each(fixture.cases)('$name emits the recorded tool events', ({
  frames,
  events
}) => {
  const { feed } = replay()
  expect(frames.flatMap(feed)).toEqual(events)
})

test('replay preserves large command output, a diff and inline image data', () => {
  const output = 'command stdout\n'.repeat(10_000)
  const diff = `diff --git a/test b/test\n--- a/test\n+++ b/test\n@@ -1 +1 @@\n-old\n+${'x'.repeat(80_000)}\n`
  const data = Buffer.alloc(1_050_000, 17).toString('base64')
  const start = (id: string, name: string, input: object) => ({
    type: 'assistant',
    message: {
      id: `message-${id}`,
      content: [{ type: 'tool_use', id, name, input }]
    }
  })
  const complete = (id: string, content: string, body?: object) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
    ...(body === undefined ? {} : { tool_use_result: body })
  })
  const frames = [
    start('command', 'Bash', { command: 'print fixture' }),
    complete('command', output),
    start('file', 'Edit', {
      file_path: 'test',
      old_string: 'old',
      new_string: 'new'
    }),
    complete('file', 'done', {
      filePath: 'test',
      oldString: 'old',
      newString: 'new',
      gitDiff: { patch: diff }
    }),
    start('preview', 'Read', { file_path: '/work/preview.png' }),
    complete('preview', '', {
      type: 'image',
      file: { base64: data, type: 'image/png' }
    })
  ]
  const events = frames.flatMap(replay().feed)
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'command',
      output
    })
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'file',
      changes: [
        { kind: 'update', path: 'test', before: 'old', after: 'new', diff }
      ]
    })
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'preview',
      images: [{ path: '/work/preview.png', data, mediaType: 'image/png' }]
    })
  )
  expect(frames.flatMap(replay().feed)).toEqual(events)
})

test('failed and stopped tools finish once with their original turn', () => {
  const { feed, state } = replay()
  const start = (id: string) =>
    feed({
      type: 'assistant',
      message: {
        id: `message-${id}`,
        content: [
          { type: 'tool_use', id, name: 'Bash', input: { command: 'false' } }
        ]
      }
    })
  start('failed')
  expect(
    feed({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'failed',
            content: 'oops',
            is_error: true
          }
        ]
      }
    })
  ).toContainEqual({
    type: 'tool.completed',
    turnId: 'turn-1',
    toolCallId: 'failed',
    output: 'oops',
    status: 'failed'
  })
  start('stopped')
  state.interruptReason = 'stop'
  expect(
    feed({ type: 'result', is_error: true }).filter(
      event => event.type === 'tool.completed'
    )
  ).toEqual([
    {
      type: 'tool.completed',
      turnId: 'turn-1',
      toolCallId: 'stopped',
      output: '',
      status: 'stopped'
    }
  ])
})

test('server search projects starts, hits, and no duplicate on replayed blocks', () => {
  const { feed } = replay()
  const frame = {
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      id: 'server-message',
      content: [
        {
          type: 'server_tool_use',
          id: 'search',
          name: 'web_search',
          input: { query: 'weather' }
        },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'search',
          content: [
            {
              type: 'web_search_result',
              title: 'T',
              url: 'https://example.test',
              encrypted_content: 'cipher',
              page_age: null
            }
          ]
        }
      ]
    }
  }
  expect(feed(frame)).toEqual([
    {
      type: 'tool.started',
      turnId: 'turn-1',
      toolCallId: 'search',
      name: 'web_search',
      kind: 'web-search',
      input: 'weather',
      subject: 'weather'
    },
    {
      type: 'tool.completed',
      turnId: 'turn-1',
      toolCallId: 'search',
      output: '',
      status: 'completed',
      hits: [{ title: 'T', url: 'https://example.test' }]
    }
  ])
  expect(feed(frame)).toEqual([])
})

test('server MCP tool start and result project in order', () => {
  const { feed } = replay()
  const frame = {
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      id: 'mcp-message',
      content: [
        {
          type: 'mcp_tool_use',
          id: 'mcp-1',
          server_name: 'desk',
          name: 'find_ticket',
          input: { id: 'T-1' }
        },
        {
          type: 'mcp_tool_result',
          tool_use_id: 'mcp-1',
          is_error: false,
          content: [{ type: 'text', text: 'found' }]
        }
      ]
    }
  }
  expect(feed(frame)).toEqual([
    {
      type: 'tool.started',
      turnId: 'turn-1',
      toolCallId: 'mcp-1',
      name: 'mcp__desk__find_ticket',
      kind: 'mcp',
      input: '{"id":"T-1"}'
    },
    {
      type: 'tool.completed',
      turnId: 'turn-1',
      toolCallId: 'mcp-1',
      output: 'found',
      status: 'completed'
    }
  ])
})

test('a turn result finalizes streamed text without an assistant frame', () => {
  const { feed } = replay()
  feed({
    type: 'stream_event',
    api_message_id: 'partial',
    parent_tool_use_id: null,
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: 'prefix' }
    }
  })
  const ended = feed({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done'
  })
  expect(ended).toContainEqual({
    type: 'text.completed',
    turnId: 'turn-1',
    itemId: 'partial:0:text:0',
    text: 'prefix'
  })
  expect(ended.findIndex(e => e.type === 'text.completed')).toBeLessThan(
    ended.findIndex(e => e.type === 'turn.completed')
  )
})
