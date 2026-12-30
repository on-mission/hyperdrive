import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

const tool = (name: string, permission?: 'allow' | 'harness') => ({
  name,
  schemaVersion: 1,
  description: name,
  inputSchema: { type: 'object' },
  ...(permission === undefined ? {} : { permission })
})

const startOptions = (
  tools: ReturnType<typeof tool>[],
  settings: Record<string, unknown> = {},
  name?: string
) => {
  const { out } = claude({ clientName: 'Hyper' }).agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { folder: '/work', ...settings },
    tools: { hash: 'tools', tools, ...(name === undefined ? {} : { name }) }
  })
  const start = out.find(item => item.type === 'send')
  if (start?.type !== 'send') throw Error('missing SDK start')
  return JSON.parse(Buffer.from(start.bytes).toString()).options as {
    allowedTools?: string[]
  }
}

test.each([
  { permission: 'supervised' },
  { permission: 'accept-edits' },
  { permission: 'auto' },
  { permission: 'supervised', interaction: 'plan' }
])("only the 'allow' tools get Claude's allow rule, at %j", selected => {
  expect(
    startOptions(
      [
        tool('read_word', 'allow'),
        tool('write_word', 'harness'),
        tool('other')
      ],
      { settings: selected }
    ).allowedTools
  ).toEqual(['mcp__hyper__read_word'])
})

test('no allow rule when no tool says allow', () => {
  expect(
    startOptions([tool('read_word'), tool('write_word', 'harness')])
      .allowedTools
  ).toBeUndefined()
})

test("the rule names the tool as Claude does, beside the consumer's own allowed tools", () => {
  expect(
    startOptions(
      [tool('read_word', 'allow')],
      { harnessOptions: { claude: { allowedTools: ['Read'] } } },
      'acme tools'
    ).allowedTools
  ).toEqual(['Read', 'mcp__acme_tools__read_word'])
})

test('a configured server Claude names the same as the host server gets no rule', () => {
  expect(
    startOptions([tool('read_word', 'allow')], {
      mcpServers: { hyper: { command: '/bin/node', args: ['/work/mcp.js'] } }
    }).allowedTools
  ).toBeUndefined()
})

test('a host tool whose name has other characters gets its rule under the name Claude gives it', () => {
  expect(
    startOptions([tool('fetch.page', 'allow'), tool('read_word', 'allow')])
      .allowedTools
  ).toEqual(['mcp__hyper__fetch_page', 'mcp__hyper__read_word'])
})

test('a call Claude makes under its name for a host tool is that host tool', () => {
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { folder: '/work' },
    tools: { hash: 'tools', tools: [tool('fetch.page', 'allow')] }
  })
  state.ready = true
  state.turn = 'turn-1'
  state.promptStarts['turn-1'] = true
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({
      kind: 'message',
      message: {
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu-1',
              name: 'mcp__hyper__fetch_page',
              input: {}
            }
          ]
        }
      }
    })}\n`
  )
  const frame = keeper.record.at(-1)
  if (frame?.kind !== 'bytes') throw Error('missing frame')
  const { out } = provider.agent.fold.apply(state, frame, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: frame.stamp.seq,
      byteOffset
    })
  })
  expect(state.toolAvailability['toolu-1']).toBe(true)
  expect(
    out.flatMap(item =>
      'event' in item && item.event.type === 'tool.started' ? [item.event] : []
    )
  ).toEqual([
    expect.objectContaining({ toolCallId: 'toolu-1', name: 'fetch.page' })
  ])
})
