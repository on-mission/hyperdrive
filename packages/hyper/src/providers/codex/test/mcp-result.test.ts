import { expect, test } from 'vitest'
import { toolOf } from '../notifications.js'

const call = (result: unknown) =>
  toolOf({
    type: 'mcpToolCall',
    id: 'item',
    server: 'imgcheck',
    tool: 'get_picture',
    status: 'completed',
    arguments: {},
    result
  } as Parameters<typeof toolOf>[0])

/** The result of a live 0.177.4 `mcpToolCall` (2026-12-24), bytes shortened. */
test('an MCP result gives its text, its images and its structured content', () => {
  const described = call({
    content: [
      { type: 'text', text: 'BEFORE-PICTURE' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      { type: 'text', text: 'AFTER-PICTURE' }
    ],
    structuredContent: { colour: 'blue', size: 64 },
    _meta: null
  })
  expect(described.tool.output).toEqual(['BEFORE-PICTUREAFTER-PICTURE'])
  expect(described.images).toEqual([
    { data: 'iVBORw0KGgo=', mediaType: 'image/png' }
  ])
  expect(described.structured).toEqual({ colour: 'blue', size: 64 })
})

test('a result that is not MCP content stays whole, as JSON', () => {
  const described = call({ answer: 42 })
  expect(described.tool.output).toEqual(['{"answer":42}'])
  expect(described.images).toBeUndefined()
})
