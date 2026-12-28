import { expect, test } from 'vitest'
import { createMcpToolLookups } from '../mcp-tools.js'

const call = (id: string, name: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input: {} }] }
})
const result = (id: string) => ({
  type: 'user',
  message: {
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]
  }
})
const status = [
  {
    name: 'probe',
    tools: [
      {
        name: 'show_card',
        _meta: { ui: { resourceUri: 'ui://probe/card.html' } }
      }
    ]
  }
]

test('a status that never answers lets the result go on after the timeout, with the reason', async () => {
  const lookups = createMcpToolLookups({
    status: () => new Promise(() => {}),
    timeoutMs: 20
  })
  lookups.seen(call('t1', 'mcp__probe__show_card'))
  expect(await lookups.before(result('t1'))).toEqual([
    {
      kind: 'mcp-tool',
      toolUseId: 't1',
      error: "Claude's MCP server status gave no answer within 20 ms."
    }
  ])
})

test('the host-tool server is never looked up, and a turn asks for the status once', async () => {
  let asked = 0
  const lookups = createMcpToolLookups({
    status: async () => {
      asked++
      return status
    },
    hostServer: 'my.host'
  })
  lookups.seen(call('h1', 'mcp__my_host__read_word'))
  expect(await lookups.before(result('h1'))).toEqual([])
  expect(asked).toBe(0)
  lookups.seen(call('t1', 'mcp__probe__show_card'))
  lookups.seen(call('t2', 'mcp__probe__show_card'))
  const frames = [
    ...(await lookups.before(result('t1'))),
    ...(await lookups.before(result('t2')))
  ]
  expect(frames.map(frame => (frame as { server?: string }).server)).toEqual([
    'probe',
    'probe'
  ])
  expect(asked).toBe(1)
  // A turn's end drops the turn's status and any call still waiting.
  lookups.seen(call('t3', 'mcp__probe__show_card'))
  lookups.seen({ type: 'result' })
  expect(await lookups.before(result('t3'))).toEqual([])
  lookups.seen(call('t4', 'mcp__probe__show_card'))
  await lookups.before(result('t4'))
  expect(asked).toBe(2)
})
