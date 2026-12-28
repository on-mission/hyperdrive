import type { DeclaredToolSet } from '../../events/values.js'
import { ToolSocket } from '../tool-socket.js'
import type { State } from './state.js'

type Tool = State['tools'][number]

/**
 * 'harness' host tools reach Cursor from Hyper's own MCP server, which the
 * SDK asks about like any MCP tool. 'allow' tools stay custom tools, which
 * the SDK never asks about. Without the server's socket every tool is a
 * custom tool.
 */
export const allowTools = (state: Pick<State, 'host'>, tools: Tool[]) =>
  state.host === null
    ? tools
    : tools.filter(tool => tool.permission === 'allow')

export const harnessTools = (state: Pick<State, 'host'>, tools: Tool[]) =>
  state.host === null ? [] : tools.filter(tool => tool.permission !== 'allow')

/** The 'harness' tools a turn's agent must be opened with, as one key. */
export const harnessKey = (
  state: Pick<State, 'host'>,
  tools: Tool[]
): string | undefined => {
  const served = harnessTools(state, tools)
  return served.length === 0
    ? undefined
    : JSON.stringify(
        served.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema
        }))
      )
}

/** A turn or starting compaction uses the current tools until it settles. */
export const servedSet = (state: State): DeclaredToolSet => ({
  ...(state.host?.name === undefined ? {} : { name: state.host.name }),
  tools: harnessTools(
    state,
    state.turn !== null || state.summarizing !== null
      ? state.tools
      : (state.nextTools ?? state.tools)
  ),
  hash: ''
})

/** A tool call the server already shows, so the SDK's own display is dropped. */
export const socketOwns = (state: State, update: unknown): boolean => {
  if (state.host === null || update === null || typeof update !== 'object')
    return false
  const record = update as Record<string, unknown>
  const nested = record['taskUpdate']
  if (nested !== undefined && socketOwns(state, nested)) return true
  if (
    record['type'] !== 'tool-call-started' &&
    record['type'] !== 'tool-call-completed'
  )
    return false
  const tool = record['toolCall'] as
    | { type?: unknown; args?: Record<string, unknown> }
    | undefined
  if (tool?.type !== 'mcp') return false
  const name = tool.args?.['toolName']
  return (
    tool.args?.['providerIdentifier'] === state.host.server &&
    typeof name === 'string' &&
    [state.tools, state.nextTools ?? []].some(set =>
      harnessTools(state, set).some(item => item.name === name)
    )
  )
}

/** Hyper's MCP server as the worker hands it to the SDK. */
export const hostServerFrame = (
  input: Parameters<typeof ToolSocket.server>[0]
) => {
  const [server] = ToolSocket.server(input, undefined, undefined, {
    includeEmpty: true
  })
  if (server === undefined) return undefined
  return {
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.fromEntries(server.env.map(item => [item.name, item.value]))
  }
}
