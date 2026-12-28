import type { JsonValue } from '../../events/values.js'
import { hostValue } from '../../platform/index.js'
import type { StartInput } from '../contract.js'
import type { SocketRelay } from '../tool-socket.js'

/** An empty host server must not replace a configured server with its name. */
export const antigravityEmptyHostAvailable = (
  input: Pick<StartInput<JsonValue>, 'settings' | 'tools'>
): boolean => {
  const servers = input.settings['publicMcpServers']
  const name = input.tools.name ?? 'hyper_host_tools'
  return (
    !Array.isArray(servers) ||
    !servers.some(
      server =>
        server !== null &&
        typeof server === 'object' &&
        !Array.isArray(server) &&
        server['name'] === name
    )
  )
}

/**
 * The relay agy starts for the app's tools. On macOS: `/bin/sh` and the
 * system's `nc` with the socket path in `<NAME>_MCP_SOCKET`, where NAME is the
 * tool-set name in capitals; an administrator who allows only exact MCP
 * servers can name this command (a tool set called `acme` gives
 * `ACME_MCP_SOCKET`). Elsewhere `nc -U` is not always there, so this is
 * undefined and Hyper's own Node relay is used.
 */
export const antigravityHostRelay = (
  serverName: string
): SocketRelay | undefined =>
  hostValue({
    macos: macosRelay(serverName),
    linux: undefined,
    windows: undefined
  })

const macosRelay = (serverName: string): SocketRelay => {
  // A shell variable holds only letters, digits and underscores.
  const word = serverName.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')
  const socketVariable = `${/^[0-9]/u.test(word) ? '_' : ''}${word}_MCP_SOCKET`
  return {
    command: '/bin/sh',
    args: ['-c', `exec /usr/bin/nc -U "$${socketVariable}"`],
    socketVariable
  }
}

/**
 * agy starts its MCP tools lazily unless the server asks for all of them
 * eagerly. Only eager tools are named `mcp_<server>_<tool>`, which is how
 * Hyper recognizes a host-tool call.
 */
export const antigravityEagerServer = (
  entry: Record<string, unknown>
): Record<string, unknown> => ({
  ...entry,
  _meta: { antigravity: { forceAllToolsEager: true } }
})
