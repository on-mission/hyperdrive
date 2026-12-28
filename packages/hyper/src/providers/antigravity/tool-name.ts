/** An MCP tool as Antigravity names it: `mcp_<server>_<tool>`. */
type AntigravityMcpToolName = `mcp_${string}_${string}`

const mcp = (server: string, tool: string): AntigravityMcpToolName =>
  `mcp_${server}_${tool}`

/** The host server's name, and the names of its tools a session selected. */
export type SelectedHostTools = {
  server: string
  selected: readonly string[]
}

/**
 * The one place Antigravity's MCP tool-name format is written and matched.
 * The single `_` separator also appears inside server and tool names, so a
 * name cannot be split back into its parts. It can only be compared with the
 * names of known tools.
 */
export const AntigravityToolName = {
  mcp,
  /** The selected host tool this native name is, or null. */
  hostTool: (
    name: string,
    { server, selected }: SelectedHostTools
  ): string | null => selected.find(tool => mcp(server, tool) === name) ?? null,
  /**
   * Whether a tool of `otherServer` could have the native name of a selected
   * host tool. A host server with that same name always collides.
   */
  collides: (
    otherServer: string,
    { server, selected }: SelectedHostTools
  ): boolean =>
    selected.some(tool => mcp(server, tool).startsWith(mcp(otherServer, '')))
}
