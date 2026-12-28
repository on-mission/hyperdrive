import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { toolEvents } from '../tools.js'

/** An ACP image block as the protocol defines it; agy has not been seen to send one. */
test("an ACP image block in a tool's content is on its completion", () => {
  const events = toolEvents(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'a picture' } },
        {
          type: 'content',
          content: {
            type: 'image',
            data: 'iVBORw0KGgo=',
            mimeType: 'image/png'
          }
        }
      ]
    },
    'turn'
  )
  expect(events).toMatchObject([
    {
      type: 'tool.completed',
      output: 'a picture',
      images: [{ data: 'iVBORw0KGgo=', mediaType: 'image/png' }]
    }
  ])
})

/**
 * agy 1.6.4 saves an MCP tool's image to a file and puts only a marker line in
 * the result (recorded live; the same on Linux with 1.6.2). The line is the
 * image's path; the text is unchanged and the file is not read.
 */
test('an image agy saved to a file is on the completion as its path', () => {
  // agy's own path, as a file URL for this platform.
  const saved = join(tmpdir(), 'brain', 'a1d82051', 'steps', '2', 'media_0.png')
  const text = `Here is the picture.\n[Resource offloaded to ${pathToFileURL(saved).href}]`
  const events = toolEvents(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1',
      name: 'mcp_acme_tools_get_picture',
      status: 'completed',
      kind: 'other',
      title: 'Run mcp_acme_tools_get_picture',
      rawOutput: text,
      content: [{ type: 'content', content: { type: 'text', text } }]
    },
    'turn'
  )
  expect(events).toMatchObject([
    {
      type: 'tool.completed',
      output: text,
      images: [{ path: saved }]
    }
  ])
  expect((events?.[0]?.['images'] as unknown[])[0]).toEqual({ path: saved })
})

test('the marker inside other text is not an image', () => {
  const events = toolEvents(
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_2',
      status: 'completed',
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'agy said [Resource offloaded to file:///tmp/a.png] here'
          }
        }
      ]
    },
    'turn'
  )
  expect(events?.[0]).not.toHaveProperty('images')
})
