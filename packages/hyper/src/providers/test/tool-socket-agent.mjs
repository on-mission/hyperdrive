import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const write = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
const clients = []
let server
const connect = async () => {
  if (server.name !== 'my_app_tools')
    throw new Error('Consumer server name was lost')
  const client = new Client({ name: 'standard-test-agent', version: '1' })
  clients.push(client)
  await client.connect(
    new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: Object.fromEntries(
        server.env.map(({ name, value }) => [name, value])
      )
    })
  )
  if (client.getServerVersion()?.name !== server.name)
    throw new Error('MCP handshake ignored the server name')
  const { tools } = await client.listTools()
  if (tools[0]?.name !== 'echo') throw new Error('Tool list was not relayed')
  if ('id' in tools[0])
    throw new Error('The consumer tool ID reached the model')
  return client
}
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line)
    if ('server' in request) {
      server = request.server
      write({ ready: true })
    } else {
      const payloads = request.text.split(',')
      for (const word of payloads) write({ tool: `${server.name}__echo`, word })

      const replies = await Promise.all(
        payloads.map(async (word, nth) => {
          const client = clients[nth] ?? (await connect())
          const result = await client.callTool({
            name: 'echo',
            arguments: { word }
          })
          return result.content[0].text
        })
      )
      write({ id: request.id, text: replies.join('|') })
    }
  }
} finally {
  await Promise.all(clients.map(client => client.close()))
}
