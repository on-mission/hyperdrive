import { expect, test } from 'vitest'
import { itemState, mapCursorUpdate } from '../events.js'

const hostNames = new Set(['echo', 'read_host_word'])
const hostArgs = {
  type: 'mcp' as const,
  args: {
    providerIdentifier: 'custom-user-tools',
    toolName: 'echo',
    args: { message: 'JUNIPER' }
  }
}

/** From a live composer-2.5 host-tool turn (2025-12-18). */
const liveSuccessResult = {
  status: 'success',
  value: {
    content: [{ text: { text: 'echo:JUNIPER' } }],
    isError: false
  }
}

type ToolResult = {
  status: string
  value?: Record<string, unknown>
  error?: unknown
}

const completed = (
  result: ToolResult,
  toolName = 'echo',
  callId = 'host-call'
) => {
  const state = itemState()
  mapCursorUpdate(
    'session',
    'turn',
    'composer-2.5',
    {
      type: 'tool-call-started',
      callId,
      toolCall: { ...hostArgs, args: { ...hostArgs.args, toolName } }
    },
    hostNames,
    undefined,
    state
  )
  return mapCursorUpdate(
    'session',
    'turn',
    'composer-2.5',
    {
      type: 'tool-call-completed',
      callId,
      toolCall: {
        ...hostArgs,
        args: { ...hostArgs.args, toolName },
        result
      }
    },
    hostNames,
    undefined,
    state
  ).find(event => event.type === 'tool.completed')
}

test('maps a successful declared host tool to plain text output', () => {
  expect(completed(liveSuccessResult)).toMatchObject({
    output: 'echo:JUNIPER',
    status: 'completed'
  })
})

test('marks a declared host tool failed when value.isError is true', () => {
  expect(
    completed({
      status: 'success',
      value: {
        content: [{ text: { text: 'not allowed' } }],
        isError: true
      }
    })
  ).toMatchObject({
    output: 'not allowed',
    status: 'failed'
  })
})

test('joins multiple live-shaped text parts in order', () => {
  expect(
    completed({
      status: 'success',
      value: {
        content: [{ text: { text: 'alpha' } }, { text: { text: 'beta' } }],
        isError: false
      }
    })
  ).toMatchObject({
    output: 'alphabeta',
    status: 'completed'
  })
})

test('keeps the full JSON when host content is not text-shaped', () => {
  const result = {
    status: 'success',
    value: {
      content: [{ blob: { id: 'opaque-1' } }],
      isError: false
    }
  }
  expect(completed(result)).toMatchObject({
    output: JSON.stringify(result),
    status: 'completed'
  })
})

test('marks a failed host tool failed even when content is not text-shaped', () => {
  const result = {
    status: 'success',
    value: {
      content: [{ blob: { id: 'opaque-1' } }],
      isError: true
    }
  }
  expect(completed(result)).toMatchObject({
    output: JSON.stringify(result),
    status: 'failed'
  })
})

test('leaves an ordinary MCP tool completion unchanged', () => {
  const result = { status: 'success', value: { rows: [1, 2] } }
  const state = itemState()
  const event = mapCursorUpdate(
    'session',
    'turn',
    'composer-2.5',
    {
      type: 'tool-call-completed',
      callId: 'mcp-call',
      toolCall: {
        type: 'mcp',
        args: { providerIdentifier: 'research', toolName: 'lookup' },
        result
      }
    },
    hostNames,
    undefined,
    state
  ).find(item => item.type === 'tool.completed')
  expect(event).toMatchObject({
    output: JSON.stringify(result),
    status: 'completed'
  })
})

/** The shape of a live SDK 1.6.1 MCP result with an image (2026-12-24). */
test('an MCP result image is on the completion, its bytes as base64', () => {
  const bytes = Buffer.from('not really a png')
  const result = {
    status: 'success',
    value: {
      content: [
        { text: { text: 'before' } },
        {
          // A Uint8Array as the worker's JSON carries it.
          image: {
            data: Object.fromEntries([...bytes].map((byte, i) => [i, byte])),
            mimeType: 'image/png'
          }
        },
        { text: { text: 'after' } }
      ],
      isError: false
    }
  }
  expect(completed(result)).toMatchObject({
    output: 'beforeafter',
    images: [{ data: bytes.toString('base64'), mediaType: 'image/png' }],
    status: 'completed'
  })
})

/** A larger image from a host tool came as a Buffer's JSON (live, 2026-12-24). */
test("an image whose bytes are a Buffer's JSON is read the same way", () => {
  const bytes = Buffer.from('not really a png')
  const result = {
    status: 'success',
    value: {
      content: [
        { text: { text: 'word' } },
        { image: { data: bytes.toJSON(), mimeType: 'image/png' } }
      ],
      isError: false
    }
  }
  expect(completed(result)).toMatchObject({
    output: 'word',
    images: [{ data: bytes.toString('base64'), mediaType: 'image/png' }]
  })
})

/** The result of a live SDK 1.6.1 generateImage call (2026-12-24). */
test('a generated image is the file the SDK names', () => {
  const state = itemState()
  const [event] = mapCursorUpdate(
    'session',
    'turn',
    'composer-2.5',
    {
      type: 'tool-call-completed',
      callId: 'gen',
      toolCall: {
        type: 'generateImage',
        args: { description: 'a green square', filePath: 'green-square.png' },
        result: {
          status: 'success',
          value: {
            filePath: '/home/.cursor/projects/p/assets/green-square.jpg'
          }
        }
      }
    },
    hostNames,
    undefined,
    state
  ).filter(item => item.type === 'tool.completed')
  expect(event).toMatchObject({
    images: [{ path: '/home/.cursor/projects/p/assets/green-square.jpg' }]
  })
})
