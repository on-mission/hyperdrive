import { z } from 'zod'
import { identifierSchema } from './id.js'
import {
  type JsonObject,
  type JsonValue,
  jsonObjectSchema,
  jsonValueSchema
} from './json.js'

/**
 * One item of a resource an MCP server returned for `readResource()`, with
 * every value as the server sent it. `mediaType` is the item's `mimeType`
 * and `meta` its `_meta`.
 */
export const resourceContentSchema = z.object({
  uri: z.string(),
  mediaType: z.string().exactOptional(),
  text: z.string().exactOptional(),
  /** Base64, for a binary item. */
  blob: z.string().exactOptional(),
  meta: jsonValueSchema.exactOptional()
})

/**
 * One part of a resource an MCP server returned.
 *
 * @useDeclaredType
 */
export type ResourceContent = z.infer<typeof resourceContentSchema>

/** The resource's items in the server's order, and the harness's answer unchanged. */
export const resourceReadSchema = z.object({
  contents: z.array(resourceContentSchema),
  raw: jsonValueSchema
})

/** What `readResource()` returns. `raw` is the harness's answer. */
export type ResourceRead = { contents: ResourceContent[]; raw: JsonValue }

/**
 * An MCP tool's result for `callTool()`: its content blocks as the harness
 * gave them, `structured` its `structuredContent`, `meta` its `_meta`, and
 * the harness's answer unchanged. A field is absent when the harness did not
 * give it.
 */
export const toolCallResultSchema = z.object({
  content: z.array(jsonValueSchema),
  structured: jsonValueSchema.exactOptional(),
  isError: z.boolean().exactOptional(),
  meta: jsonValueSchema.exactOptional(),
  raw: jsonValueSchema
})

/** What `callTool()` returns. `raw` is the harness's answer. */
export type ToolCallResult = {
  content: JsonValue[]
  structured?: JsonValue
  isError?: boolean
  meta?: JsonValue
  raw: JsonValue
}

export const readResourceInputSchema = z
  .object({
    sessionId: identifierSchema,
    server: z.string().min(1),
    uri: z.string().min(1)
  })
  .strict()

/**
 * Read a resource from one of the session's MCP servers, through the
 * session's running agent. `server` is the server's name as a tool page's
 * `server` gives it.
 */
export type ReadResourceInput = {
  sessionId: string
  server: string
  uri: string
  signal?: AbortSignal
}

export const callToolInputSchema = z
  .object({
    sessionId: identifierSchema,
    server: z.string().min(1),
    tool: z.string().min(1),
    arguments: jsonObjectSchema.optional()
  })
  .strict()

/**
 * Call a tool on one of the session's MCP servers, through the session's
 * running agent, with no turn. `tool` is the tool's name on that server.
 */
export type CallToolInput = {
  sessionId: string
  server: string
  tool: string
  arguments?: JsonObject
  signal?: AbortSignal
}
