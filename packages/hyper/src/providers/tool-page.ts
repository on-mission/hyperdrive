import type { JsonValue } from '../events/json.js'
import type { ToolPage } from '../events/schema.js'

const recordOf = (
  value: JsonValue | undefined
): { [key: string]: JsonValue } | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : undefined

const addressOf = (value: JsonValue | undefined): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * The page an MCP tool's own `_meta` declares (MCP Apps): its address from
 * `ui.resourceUri`, else the older flat `ui/resourceUri`, and the `_meta` as
 * the harness gave it as the declaration. Undefined when it declares none.
 */
export const declaredPage = (input: {
  server: string
  tool: string
  meta?: JsonValue | undefined
}): ToolPage | undefined => {
  const meta = recordOf(input.meta)
  if (meta === undefined) return undefined
  const uri =
    addressOf(recordOf(meta['ui'])?.['resourceUri']) ??
    addressOf(meta['ui/resourceUri'])
  if (uri === undefined) return undefined
  return {
    kind: 'resource',
    server: input.server,
    tool: input.tool,
    uri,
    declaration: meta
  }
}
