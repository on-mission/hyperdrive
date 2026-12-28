import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { expect, test } from 'vitest'
import { startClaudeSdkWorker } from '../sdk-worker.js'
import type { ClaudeWorkerCallbackFrame } from '../worker-callbacks.js'

test('keeps the native MCP server and forwards permission and tool callbacks', async () => {
  let options: Options | undefined
  let closed = false
  let servers: Parameters<Query['setMcpServers']>[0] | undefined
  const frames: ClaudeWorkerCallbackFrame[] = []
  const worker = startClaudeSdkWorker({
    sdk: {
      createSdkMcpServer,
      query: args => {
        options = args.options
        return {
          setMcpServers: async (
            value: Parameters<Query['setMcpServers']>[0]
          ) => {
            servers = value
            return { added: [], removed: [], errors: {} }
          },
          close: () => {
            closed = true
          }
        } as unknown as Query
      }
    },
    prompt: 'offline',
    options: {},
    hooks: {},
    host: {
      name: 'host',
      tools: [
        { name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }
      ]
    },
    send: frame => frames.push(frame)
  })
  const config = options?.mcpServers?.['host']
  if (config?.type !== 'sdk') throw new Error('missing native SDK server')
  const client = new Client({ name: 'offline-test', version: '1' })
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  await Promise.all([
    config.instance.connect(serverTransport),
    client.connect(clientTransport)
  ])
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual([
    'echo'
  ])
  await worker.setHostTools([
    { name: 'new', description: 'New', inputSchema: { type: 'object' } }
  ])
  await worker.setMcpServers({})
  expect(Object.keys(servers ?? {})).toEqual(['host'])
  await worker.setHostTools([
    { name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }
  ])
  const result = client.callTool({ name: 'echo', arguments: { value: 1 } })
  await viWait(() => frames.length === 1)
  const callback = frames[0]
  if (callback?.kind !== 'callback') throw new Error('missing callback')
  expect(callback.name).toBe('host-tool')
  expect(callback.input).toMatchObject({
    name: 'echo',
    arguments: { value: 1 }
  })
  worker.answer({
    kind: 'callback-result',
    id: callback.id,
    result: { content: [{ type: 'text', text: 'done' }] }
  })
  expect(await result).toMatchObject({ content: [{ text: 'done' }] })
  if (options?.canUseTool === undefined)
    throw new Error('missing permission callback')
  const permission = options.canUseTool(
    'Read',
    { path: '/tmp/example' },
    {
      signal: new AbortController().signal,
      toolUseID: 'tool-1',
      requestId: 'request-1'
    }
  )
  const permissionFrame = frames[1]
  if (permissionFrame?.kind !== 'callback')
    throw new Error('missing permission request')
  expect(permissionFrame.name).toBe('permission')
  worker.answer({
    kind: 'callback-result',
    id: permissionFrame.id,
    result: { behavior: 'deny', message: 'declined' }
  })
  await expect(permission).resolves.toMatchObject({ behavior: 'deny' })
  worker.close()
  expect(closed).toBe(true)
  await client.close()
})

const viWait = async (ready: () => boolean) => {
  for (let i = 0; i < 100 && !ready(); i++)
    await new Promise(resolve => setTimeout(resolve, 5))
  if (!ready()) throw new Error('callback timeout')
}
