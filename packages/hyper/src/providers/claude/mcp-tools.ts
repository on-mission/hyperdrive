import type { JsonValue } from '../../events/json.js'

/** Claude Code's own server for pages it publishes for the person. */
export const artifactsServer = 'claude-artifacts'

// Claude Code names an MCP tool `mcp__<server>__<tool>`, each part with
// every character outside [a-zA-Z0-9_-] replaced by `_`.
const normalized = (name: string): string =>
  name.replace(/[^a-zA-Z0-9_-]/g, '_')

/** The name Claude Code gives a server's tool. */
export const claudeMcpToolName = (server: string, tool: string): string =>
  `mcp__${normalized(server)}__${normalized(tool)}`

/** The server and tool behind a Claude tool name, and the tool's `_meta`. */
export type ClaudeMcpTool = {
  server: string
  tool: string
  meta?: JsonValue
}

const recordOf = (value: unknown): { [key: string]: JsonValue } | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as { [key: string]: JsonValue })
    : undefined

/**
 * The tool a Claude tool name calls, found in Claude's MCP server status
 * (`mcpServerStatus()`) by the name Claude gives each listed tool. Undefined
 * when no listed tool has that name.
 */
export const findMcpTool = (
  name: string,
  servers: unknown
): ClaudeMcpTool | undefined => {
  if (!name.startsWith('mcp__') || !Array.isArray(servers)) return undefined
  for (const entry of servers) {
    const server = recordOf(entry)
    const serverName = server?.['name']
    const tools = server?.['tools']
    if (typeof serverName !== 'string' || !Array.isArray(tools)) continue
    for (const item of tools) {
      const tool = recordOf(item)
      const toolName = tool?.['name']
      if (typeof toolName !== 'string') continue
      if (claudeMcpToolName(serverName, toolName) !== name) continue
      const meta = tool?.['_meta']
      return {
        server: serverName,
        tool: toolName,
        ...(meta === undefined ? {} : { meta })
      }
    }
  }
  return undefined
}

type Block = {
  type?: unknown
  id?: unknown
  name?: unknown
  tool_use_id?: unknown
}

const blocksOf = (message: unknown, role: 'assistant' | 'user'): Block[] => {
  const outer = recordOf(message)
  if (outer?.['type'] !== role) return []
  const content = recordOf(outer['message'])?.['content']
  return Array.isArray(content) ? (content as Block[]) : []
}

/**
 * How long the worker holds a tool's result for Claude's MCP server status.
 * The status is a local control round trip: Claude answered it within about
 * 20 ms live (Claude Code 2.1.352), so 2 s is a hundred times that, and a
 * result held longer than that would be a visible stall. On timeout the
 * result goes on without a page.
 */
export const statusTimeoutMs = 2000

/**
 * Worker side: the declaration of each MCP tool the model calls, so the
 * fold can tell which calls produced a page. Claude's stream does not carry
 * a tool's `_meta`; its MCP server status does. The status is asked for at
 * the first such call of a turn and kept for the turn, and its answer for a
 * call is written to the record before that call's result, as an `mcp-tool`
 * frame, so replay sees the same order. The consumer's own host-tool server
 * declares no pages and is never looked up.
 */
export const createMcpToolLookups = (input: {
  status: () => Promise<unknown>
  /** The consumer's host-tool server, as the session names it. */
  hostServer?: string
  timeoutMs?: number
}) => {
  const timeoutMs = input.timeoutMs ?? statusTimeoutMs
  const skipped = [
    `mcp__${normalized(artifactsServer)}__`,
    ...(input.hostServer === undefined
      ? []
      : [`mcp__${normalized(input.hostServer)}__`])
  ]
  const pending = new Map<string, string>()
  // One status per turn, asked for at the turn's first MCP call.
  let turnStatus: Promise<unknown> | null = null
  const status = (): Promise<unknown> => {
    turnStatus ??= input.status().then(
      servers => servers,
      (cause: unknown) => ({
        error: cause instanceof Error ? cause.message : String(cause)
      })
    )
    return turnStatus
  }
  const answer = async (): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<unknown>(resolve => {
      timer = setTimeout(
        () =>
          resolve({
            error: `Claude's MCP server status gave no answer within ${timeoutMs} ms.`
          }),
        timeoutMs
      )
    })
    try {
      return await Promise.race([status(), timedOut])
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    /** After a message is passed on: note each MCP tool it calls; a turn's end clears the turn. */
    seen(message: unknown): void {
      if (recordOf(message)?.['type'] === 'result') {
        pending.clear()
        turnStatus = null
        return
      }
      for (const block of blocksOf(message, 'assistant')) {
        if (
          block.type !== 'tool_use' ||
          typeof block.id !== 'string' ||
          typeof block.name !== 'string' ||
          !block.name.startsWith('mcp__') ||
          skipped.some(prefix => (block.name as string).startsWith(prefix))
        )
          continue
        pending.set(block.id, block.name)
        void status()
      }
    },
    /** Before a message is passed on: the frames for the results it holds. */
    async before(message: unknown): Promise<JsonValue[]> {
      const frames: JsonValue[] = []
      for (const block of blocksOf(message, 'user')) {
        if (
          block.type !== 'tool_result' ||
          typeof block.tool_use_id !== 'string'
        )
          continue
        const name = pending.get(block.tool_use_id)
        if (name === undefined) continue
        pending.delete(block.tool_use_id)
        const servers = await answer()
        const failed = recordOf(servers)?.['error']
        if (typeof failed === 'string') {
          frames.push({
            kind: 'mcp-tool',
            toolUseId: block.tool_use_id,
            error: failed
          })
          continue
        }
        const tool = findMcpTool(name, servers)
        if (tool === undefined) continue
        frames.push({
          kind: 'mcp-tool',
          toolUseId: block.tool_use_id,
          server: tool.server,
          tool: tool.tool,
          ...(tool.meta === undefined ? {} : { meta: tool.meta })
        })
      }
      return frames
    }
  }
}
