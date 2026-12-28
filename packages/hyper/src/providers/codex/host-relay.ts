import type { JsonValue } from '../../events/values.js'
import type { StartInput } from '../contract.js'

/** Do not replace a same-named app MCP server with an empty host relay. */
export const codexEmptyHostAvailable = (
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
