import { expect, test } from 'vitest'

const tool = (name: string, permission?: 'allow') => ({
  name,
  description: name,
  inputSchema: { type: 'object' },
  schemaVersion: 1,
  ...(permission === undefined ? {} : { permission })
})

const start = async () => {
  const { cursor } = await import('../index.js')
  const { incarnation } = await import('../../../test/fake-keeper.js')
  const bundle = cursor({ clientName: 'Hyper' })
  const started = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp',
    sessionId: 'session' as import('../../../events/values.js').SessionId,
    incarnation,
    socketRoot: '/tmp/hyper-sockets',
    settings: { permission: 'accept-edits' },
    tools: {
      name: 'consumer',
      hash: 'hash',
      tools: [tool('quick', 'allow'), tool('careful')]
    }
  })
  return { bundle, incarnation, ...started }
}

test("'allow' tools go as custom tools and 'harness' tools to Hyper's MCP server", async () => {
  const { out } = await start()
  const send = out.find(item => item.type === 'send')
  if (send?.type !== 'send') throw new Error('No open frame')
  const open = JSON.parse(Buffer.from(send.bytes).toString('utf8'))
  expect(open.host.tools.map((item: { name: string }) => item.name)).toEqual([
    'quick'
  ])
  expect(JSON.parse(open.host.harness)).toEqual([
    { name: 'careful', description: 'careful', inputSchema: { type: 'object' } }
  ])
  expect(open.hostServer).toMatchObject({
    name: 'consumer',
    command: process.execPath
  })
})

test("the SDK's own display of a 'harness' tool call is left to the server", async () => {
  const { bundle, state, incarnation } = await start()
  const { FakeKeeper, stdio } = await import('../../../test/fake-keeper.js')
  state.turn = 'turn'
  const keeper = new FakeKeeper()
  const call = (server: string, name: string) =>
    `${JSON.stringify({
      kind: 'delta',
      onDelta: {
        update: {
          type: 'tool-call-started',
          callId: `call-${server}-${name}`,
          toolCall: {
            type: 'mcp',
            args: { providerIdentifier: server, toolName: name, args: {} }
          }
        }
      }
    })}\n`
  keeper.inbound(call('consumer', 'careful') + call('other', 'careful'))
  const entry = keeper.record.at(-1)!
  const out = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: entry.stamp.seq,
      byteOffset
    })
  }).out
  const started = out.flatMap(item =>
    item.type === 'event' && item.event.type === 'tool.started'
      ? [item.event['toolCallId']]
      : []
  )
  expect(started).toEqual(['call-other-careful'])
})

test.each([
  ['an old worker, whose body has no socket', false, ['quick', 'careful']],
  ['a worker with the server', true, ['quick']]
] as const)('a takeover of %s keeps its host tools where they are', async (_label, withSocket, custom) => {
  const { cursor } = await import('../index.js')
  const { incarnation } = await import('../../../test/fake-keeper.js')
  const { ToolSocket } = await import('../../tool-socket.js')
  const bundle = cursor({ clientName: 'Hyper' })
  const tools = [tool('quick', 'allow'), tool('careful')]
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp',
    sessionId: 'session' as import('../../../events/values.js').SessionId,
    incarnation,
    socketRoot: '/tmp/hyper-sockets',
    settings: {},
    tools: { name: 'consumer', hash: 'hash', tools },
    // A body saved before Hyper's MCP server has no `socket`.
    body: {
      agentId: 'agent-1',
      settings: { permission: 'accept-edits' },
      tools,
      modelId: 'default',
      context: null,
      ...(withSocket ? { socket: ToolSocket.initial() } : {})
    }
  })
  const encoded = bundle.agent.driver.encode(
    state,
    { type: 'prompt', text: 'next' },
    'next'
  )
  if (!Array.isArray(encoded)) throw new Error('Prompt refused')
  const prompt = JSON.parse(Buffer.from(encoded[0]!.bytes).toString('utf8'))
  expect(prompt.host.tools.map((item: { name: string }) => item.name)).toEqual(
    custom
  )
  expect(prompt.host.harness === undefined).toBe(!withSocket)
})
