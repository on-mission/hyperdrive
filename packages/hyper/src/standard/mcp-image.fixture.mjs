import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js'

// argv[2]: a PNG as base64. The tool returns it between two text blocks.
const png = process.argv[2]
const server = new Server(
  { name: 'picture-check', version: '1.0.0' },
  { capabilities: { tools: {} } }
)
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'read_picture',
      description: 'Return the picture for this test.',
      inputSchema: { type: 'object', properties: {} }
    }
  ]
}))
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [
    { type: 'text', text: 'picture follows' },
    { type: 'image', data: png, mimeType: 'image/png' },
    { type: 'text', text: 'picture sent' }
  ]
}))
await server.connect(new StdioServerTransport())
