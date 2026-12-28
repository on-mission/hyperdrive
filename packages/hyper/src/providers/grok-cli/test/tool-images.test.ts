import { expect, test } from 'vitest'
import { GrokToolBody } from '../tool-body.js'

/** The shape of a live grok 1.0.116 MCP result (2026-12-24), bytes shortened. */
const mcp = (text: string) =>
  GrokToolBody.of(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'completed',
      rawOutput: {
        type: 'MCP',
        tool_name: 'get_picture',
        server_name: 'imgcheck',
        output: { OkayOutput: text }
      }
    },
    undefined
  ).body.images

test("an MCP result's whole `data:` image line is an image", () => {
  expect(
    mcp('BEFORE-PICTURE\ndata:image/png;base64,iVBORw0KGgo=\nAFTER-PICTURE')
  ).toEqual([{ data: 'iVBORw0KGgo=', mediaType: 'image/png' }])
})

test('a `data:` URL that is only part of a line stays text', () => {
  expect(mcp('see data:image/png;base64,iVBORw0KGgo=')).toBeUndefined()
  expect(mcp('data:text/plain;base64,aGVsbG8=')).toBeUndefined()
})

/** The shape of a live grok 1.0.116 `image_gen` completion (2026-12-24). */
test('a generated image is the file Grok saved', () => {
  expect(
    GrokToolBody.of(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call',
        status: 'completed',
        rawOutput: {
          type: 'ImageGen',
          path: '/home/.grok/sessions/s/images/green-square.jpg',
          filename: 'green-square.jpg',
          session_folder: 'images'
        }
      },
      undefined
    ).body.images
  ).toEqual([{ path: '/home/.grok/sessions/s/images/green-square.jpg' }])
})
