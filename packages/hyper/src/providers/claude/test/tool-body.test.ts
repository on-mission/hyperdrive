import { describe, expect, test } from 'vitest'
import { clientToolBody } from '../tool-body.js'

describe('clientToolBody images', () => {
  const readBody = {
    type: 'image',
    file: { base64: 'AAAA', type: 'image/png' }
  }
  const read = { path: '/tmp/dot.png', data: 'AAAA', mediaType: 'image/png' }
  const contentImage = (data: string) => [
    {
      type: 'image',
      source: { type: 'base64', data, media_type: 'image/png' }
    }
  ]

  test('a Read image is not repeated by its own content block (seen live)', () => {
    expect(
      clientToolBody('Read', readBody, '/tmp/dot.png', contentImage('AAAA'))
        .body.images
    ).toEqual([read])
  })

  /** `tool_use_result` of a live MCP call whose server sent structured content (2026-12-24). */
  test("an MCP tool's structured content is carried", () => {
    const content = [{ type: 'text', text: '{"colour":"blue"}' }]
    expect(
      clientToolBody(
        'mcp__imgcheck__get_picture',
        { content, structuredContent: { colour: 'blue' } },
        undefined,
        content
      ).body.structured
    ).toEqual({ colour: 'blue' })
  })
})
