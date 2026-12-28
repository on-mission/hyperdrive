import { expect, test } from 'vitest'
import { findMcpTool } from '../claude/mcp-tools.js'
import { clientToolBody } from '../claude/tool-body.js'
import { threadItemSchema, toolOf } from '../codex/notifications.js'
import { GrokToolBody } from '../grok-cli/tool-body.js'
import { mcpReadOutput } from '../grok-cli/tool-ui.js'

// Shapes as each harness sent them for one MCP tool whose `_meta` declares a
// page (`ui://probe/card.html`), recorded on Codex 0.177.4, Grok 1.0.116 and
// Claude Code 2.1.352.
const uri = 'ui://probe/card.html'
const resultMeta = {
  ui: { resourceUri: uri },
  'openai/outputTemplate': uri,
  'probe/result-meta': 'kept?'
}

test("Codex: the item's page address and display mode are the call's page, not a resource", () => {
  const item = threadItemSchema.parse({
    type: 'mcpToolCall',
    id: 'exec-1',
    server: 'probe',
    tool: 'show_card',
    status: 'completed',
    arguments: { title: 'Hello' },
    appContext: null,
    mcpAppResourceUri: uri,
    mcpAppUi: { resourceUri: uri, preferredModelDisplayMode: 'fullscreen' },
    result: {
      content: [{ type: 'text', text: 'Card shown: Hello' }],
      structuredContent: { title: 'Hello', shown: true },
      _meta: resultMeta
    },
    error: null
  })
  if (item.type !== 'mcpToolCall') throw new Error('not an MCP call')
  const described = toolOf(item)
  expect(described).toMatchObject({
    page: {
      kind: 'resource',
      server: 'probe',
      tool: 'show_card',
      uri,
      display: 'fullscreen'
    },
    resultMeta,
    structured: { title: 'Hello', shown: true }
  })
  expect(described).not.toHaveProperty('resources')
})

test("Grok: the completed update's own _meta declares the page; rawOutput._meta is the result's", () => {
  const declaration = {
    ui: { resourceUri: uri, visibility: ['model', 'app'] },
    'ui/resourceUri': uri,
    'openai/outputTemplate': uri,
    'probe/other': 'kept?'
  }
  const { body } = GrokToolBody.of(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      rawOutput: {
        type: 'MCP',
        tool_name: 'show_card',
        server_name: 'probe',
        output: { OkayOutput: 'Card shown: Hello' },
        _meta: resultMeta
      },
      _meta: declaration
    },
    undefined
  )
  expect(body).toEqual({
    resultMeta,
    page: {
      kind: 'resource',
      server: 'probe',
      tool: 'show_card',
      uri,
      declaration
    }
  })
})

test('Grok: a resource read answers inside a result of its own', () => {
  const answer = {
    result: {
      contents: [
        {
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html>',
          _meta: { ui: { prefersBorder: true } }
        }
      ]
    }
  }
  expect(mcpReadOutput({ id: 'resource/c1', result: answer }, 's1')).toEqual({
    type: 'resource-result',
    commandId: 'c1',
    result: {
      contents: [
        {
          uri,
          mediaType: 'text/html;profile=mcp-app',
          text: '<!doctype html>',
          meta: { ui: { prefersBorder: true } }
        }
      ],
      raw: answer
    }
  })
})

test("Claude: a tool's declaration is found in the MCP server status by the name Claude gives it", () => {
  const status = [
    {
      name: 'probe',
      status: 'connected',
      tools: [
        {
          name: 'show_card',
          annotations: {},
          _meta: {
            ui: { resourceUri: uri, visibility: ['model', 'app'] },
            'ui/resourceUri': uri
          }
        }
      ]
    }
  ]
  expect(findMcpTool('mcp__probe__show_card', status)).toEqual({
    server: 'probe',
    tool: 'show_card',
    meta: status[0]?.tools[0]?._meta
  })
  expect(findMcpTool('mcp__probe__other', status)).toBeUndefined()
})

test("Claude: its own page server's typed url and title are a link page; its text never is", () => {
  const published = {
    content: [{ type: 'text', text: '{"url":"https://example.com/text-url"}' }],
    url: 'https://example.com/page',
    title: 'Probe page'
  }
  expect(
    clientToolBody(
      'mcp__claude-artifacts__publish_version',
      published,
      undefined,
      null
    ).body.page
  ).toEqual({
    kind: 'link',
    url: 'https://example.com/page',
    title: 'Probe page'
  })
  const { url: _url, ...untyped } = published
  expect(
    clientToolBody(
      'mcp__claude-artifacts__read_artifact',
      untyped,
      undefined,
      null
    ).body.page
  ).toBeUndefined()
  expect(
    clientToolBody('mcp__other__publish', published, undefined, null).body.page
  ).toBeUndefined()
})
