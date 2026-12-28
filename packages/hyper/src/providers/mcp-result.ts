import type { JsonValue } from '../events/json.js'
import type { ImageRef } from '../events/schema.js'
import type {
  ResourceContent,
  ResourceRead,
  ToolCallResult
} from '../events/tool-ui.js'
import type { HostToolImage, HostToolResult } from './contract.js'

/** What an MCP tool result holds, as a `tool.completed` carries it. */
export type McpResultBody = {
  /** The result's text blocks, joined in order. */
  output: string
  images?: ImageRef[]
  structured?: JsonValue
}

const recordOf = (
  value: JsonValue | undefined
): { [key: string]: JsonValue } | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : undefined

const imageOf = (block: { [key: string]: JsonValue }): ImageRef[] => {
  if (block['type'] !== 'image') return []
  const data = block['data']
  if (typeof data !== 'string' || data.length === 0) return []
  const mediaType = block['mimeType']
  return [
    {
      data,
      ...(typeof mediaType === 'string' && mediaType.length > 0
        ? { mediaType }
        : {})
    }
  ]
}

/**
 * An MCP `CallToolResult` (`{ content, structuredContent? }`) read into its
 * text, its images and its structured content. Null when the value is not
 * one, so the caller keeps its own rendering. Blocks of other kinds stay in
 * the vendor's frame.
 */
export const mcpResultBody = (
  result: JsonValue | undefined
): McpResultBody | null => {
  const record = recordOf(result)
  const content = record?.['content']
  if (record === undefined || !Array.isArray(content)) return null
  const blocks = content.flatMap(block => {
    const read = recordOf(block)
    return read === undefined ? [] : [read]
  })
  const output = blocks
    .flatMap(block =>
      block['type'] === 'text' && typeof block['text'] === 'string'
        ? [block['text']]
        : []
    )
    .join('')
  const images = blocks.flatMap(imageOf)
  const structured = record['structuredContent']
  return {
    output,
    ...(images.length === 0 ? {} : { images }),
    ...(structured === undefined || structured === null ? {} : { structured })
  }
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** A host tool's result as MCP content: its text, then its images. */
export const hostToolContent = (
  result: Pick<HostToolResult, 'text' | 'images'>
): McpContentBlock[] => [
  { type: 'text', text: result.text },
  ...(result.images ?? []).map(
    (image): McpContentBlock => ({
      type: 'image',
      data: image.data,
      mimeType: image.mediaType
    })
  )
]

/** The images in a value a driver was handed as a host tool's result. */
export const hostToolImages = (value: unknown): HostToolImage[] =>
  Array.isArray(value)
    ? value.flatMap((image: unknown): HostToolImage[] => {
        if (image === null || typeof image !== 'object') return []
        const { data, mediaType } = image as Record<string, unknown>
        return typeof data === 'string' && typeof mediaType === 'string'
          ? [{ data, mediaType }]
          : []
      })
    : []

const textOf = (value: JsonValue | undefined): string | undefined =>
  typeof value === 'string' ? value : undefined

/**
 * An MCP `ReadResourceResult` (`{ contents }`) as `readResource()` returns
 * it: each item with its values unchanged, `mimeType` as `mediaType` and
 * `_meta` as `meta`, and the whole answer as `raw`. Null when the value is
 * not one.
 */
export const resourceRead = (
  answer: JsonValue | undefined
): ResourceRead | null => {
  const contents = recordOf(answer)?.['contents']
  if (answer === undefined || !Array.isArray(contents)) return null
  const items: ResourceContent[] = []
  for (const item of contents) {
    const read = recordOf(item)
    const uri = textOf(read?.['uri'])
    if (read === undefined || uri === undefined) return null
    const mediaType = textOf(read['mimeType'])
    const text = textOf(read['text'])
    const blob = textOf(read['blob'])
    const meta = read['_meta']
    items.push({
      uri,
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(text === undefined ? {} : { text }),
      ...(blob === undefined ? {} : { blob }),
      ...(meta === undefined || meta === null ? {} : { meta })
    })
  }
  return { contents: items, raw: answer }
}

/**
 * An MCP `CallToolResult` as `callTool()` returns it: the content blocks
 * unchanged, `structuredContent` as `structured`, `_meta` as `meta`, and the
 * whole answer as `raw`. Null when the value is not one.
 */
export const toolCallResult = (
  answer: JsonValue | undefined
): ToolCallResult | null => {
  const record = recordOf(answer)
  const content = record?.['content']
  if (answer === undefined || record === undefined || !Array.isArray(content))
    return null
  const structured = record['structuredContent']
  const isError = record['isError']
  const meta = record['_meta']
  return {
    content,
    ...(structured === undefined || structured === null ? {} : { structured }),
    ...(typeof isError === 'boolean' ? { isError } : {}),
    ...(meta === undefined || meta === null ? {} : { meta }),
    raw: answer
  }
}

/** An MCP result's `_meta`, when it has one. */
export const resultMetaOf = (
  result: JsonValue | undefined
): JsonValue | undefined => {
  const meta = recordOf(result)?.['_meta']
  return meta === undefined || meta === null ? undefined : meta
}
