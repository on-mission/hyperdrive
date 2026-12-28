import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js'

const word = process.argv[2]
const server = new Server(
  { name: 'input-check', version: '1.0.0' },
  { capabilities: { tools: {} } }
)
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'read_word',
      description: 'Return the word for this test.',
      inputSchema: { type: 'object', properties: {} }
    }
  ]
}))
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: word }]
}))
await server.connect(new StdioServerTransport())
