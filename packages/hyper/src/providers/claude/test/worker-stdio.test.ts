import { PassThrough } from 'node:stream'
import { createSdkMcpServer, type Query } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { expect, test } from 'vitest'
import { serveClaudeWorker } from '../worker-stdio.js'

test('host tool changes report applied and retry idempotently', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames: Array<Record<string, unknown>> = []
  stdout.on('data', chunk => frames.push(JSON.parse(String(chunk))))
  let options: import('@anthropic-ai/claude-agent-sdk').Options | undefined
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      createSdkMcpServer,
      query: args => {
        options = args.options
        return {
          close() {},
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => {})
          }
        } as unknown as Query
      }
    }
  })
  const send = (value: unknown) => stdin.write(`${JSON.stringify(value)}\n`)
  send({ kind: 'start', host: { name: 'host', tools: [] } })
  const server = options?.mcpServers?.['host']
  if (server?.type !== 'sdk') throw new Error('missing endpoint')
  const client = new Client({ name: 'test', version: '1' })
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  await Promise.all([
    server.instance.connect(serverTransport),
    client.connect(clientTransport)
  ])
  expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true)
  const tools = [
    { name: 'new', description: 'new', inputSchema: { type: 'object' } }
  ]
  send({ kind: 'set-host-tools', id: 'change', tools })
  await new Promise(resolve => setImmediate(resolve))
  expect(frames).toContainEqual({
    kind: 'host-tools-result',
    id: 'change',
    status: 'applied'
  })
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual([
    'new'
  ])
  send({ kind: 'set-host-tools', id: 'change', tools })
  await new Promise(resolve => setImmediate(resolve))
  expect(
    frames.filter(
      frame =>
        frame['kind'] === 'host-tools-result' && frame['status'] === 'applied'
    )
  ).toHaveLength(2)
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual([
    'new'
  ])
  send({ kind: 'set-host-tools', id: 'next', tools: [] })
  await new Promise(resolve => setImmediate(resolve))
  expect(frames).toContainEqual({
    kind: 'host-tools-result',
    id: 'next',
    status: 'applied'
  })
  expect((await client.listTools()).tools).toEqual([])
  send({ kind: 'close' })
  await client.close()
})

test('decodes split UTF-8 and closes a running query', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const chunks: Buffer[] = []
  stdout.on('data', chunk => chunks.push(chunk as Buffer))
  let prompt: unknown
  let closed = false
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      query: args => {
        prompt = args.prompt
        return {
          close() {
            closed = true
          },
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => {})
          }
        } as unknown as Query
      },
      createSdkMcpServer: () => {
        throw new Error('unexpected')
      }
    }
  })
  const bytes = Buffer.from(
    `${JSON.stringify({ kind: 'start', prompt: '雪' })}\n`
  )
  const split = bytes.indexOf(Buffer.from('雪')) + 1
  stdin.write(bytes.subarray(0, split))
  stdin.write(bytes.subarray(split))
  expect(prompt).toBe('雪')
  stdin.write('{"kind":"close"}\n')
  expect(closed).toBe(true)
  expect(
    Buffer.concat(chunks)
      .toString()
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
  ).toEqual([
    {
      kind: 'started',
      reads: [
        'supportedCommands',
        'mcpReadResource',
        'mcpCall',
        'stopTask',
        'getTaskOutput'
      ]
    },
    { kind: 'exit' }
  ])
})

test('forwards an SDK message with unknown fields unchanged', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const chunks: Buffer[] = []
  stdout.on('data', chunk => chunks.push(chunk as Buffer))
  const message = {
    type: 'future_sdk_message',
    uuid: 'sdk-id',
    nested: { list: [null, false, '雪'], extra: { number: 17 } },
    unfamiliar_field: 'verbatim'
  }
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      query: () =>
        ({
          close() {},
          async *[Symbol.asyncIterator]() {
            yield message
          }
        }) as unknown as Query,
      createSdkMcpServer: () => {
        throw new Error('unexpected')
      }
    }
  })
  stdin.write('{"kind":"start"}\n')
  await new Promise(resolve => setImmediate(resolve))
  const frames = Buffer.concat(chunks)
    .toString()
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  expect(frames.filter(frame => frame.kind === 'message')).toEqual([
    { kind: 'message', message }
  ])
})

test.each([
  'startup',
  'stream'
] as const)('preserves SDK error fields from a %s failure', async stage => {
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    chunks: Buffer[] = []
  stdout.on('data', chunk => chunks.push(chunk as Buffer))
  const failure = Object.assign(new Error('The SDK refused the request.'), {
    code: 'authentication_failed',
    status: 401,
    detail: { vendor: 'original' }
  })
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      query: () => {
        if (stage === 'startup') throw failure
        return {
          close() {},
          async *[Symbol.asyncIterator]() {
            yield* []
            throw failure
          }
        } as unknown as Query
      },
      createSdkMcpServer: () => {
        throw Error('unexpected')
      }
    }
  })
  stdin.write('{"kind":"start"}\n')
  await new Promise(resolve => setImmediate(resolve))
  const frames = Buffer.concat(chunks)
    .toString()
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  expect(frames).toContainEqual(
    expect.objectContaining({
      kind: 'error',
      message: failure.message,
      error: {
        name: 'Error',
        message: failure.message,
        stack: failure.stack,
        code: 'authentication_failed',
        status: 401,
        detail: { vendor: 'original' }
      }
    })
  )
  expect(frames.some(frame => frame.kind === 'started')).toBe(
    stage === 'stream'
  )
})
