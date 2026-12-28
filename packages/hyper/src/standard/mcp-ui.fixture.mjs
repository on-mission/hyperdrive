import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js'

// One tool that declares a page (an MCP App): its `_meta.ui.resourceUri`
// names a `ui://` resource of type `text/html;profile=mcp-app`. The tool
// returns its title back as structured content, with a result `_meta`.
const uri = 'ui://pagecheck/card.html'
const mimeType = 'text/html;profile=mcp-app'
const html =
  '<!doctype html><html><body><h1 id="card">PAGE CHECK</h1></body></html>'
const server = new Server(
  { name: 'page-check', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {} } }
)
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'show_card',
      description: 'Show a card to the user. Call it with a title.',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title']
      },
      _meta: { ui: { resourceUri: uri, visibility: ['model', 'app'] } }
    }
  ]
}))
server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ uri, name: 'card', mimeType }]
}))
server.setRequestHandler(ReadResourceRequestSchema, async () => ({
  contents: [
    { uri, mimeType, text: html, _meta: { ui: { prefersBorder: true } } }
  ]
}))
server.setRequestHandler(CallToolRequestSchema, async request => {
  const title = String(request.params.arguments?.['title'] ?? '')
  return {
    content: [{ type: 'text', text: `Card shown: ${title}` }],
    structuredContent: { title, shown: true },
    _meta: { 'pagecheck/result': title }
  }
})
await server.connect(new StdioServerTransport())
