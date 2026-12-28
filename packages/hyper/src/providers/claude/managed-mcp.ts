import { hostOperatingSystem } from '../../platform/index.js'

/**
 * Where Claude Code itself reads a machine-wide managed MCP config on this
 * host.
 */
export const claudeManagedMcpPath = (): string => {
  switch (hostOperatingSystem()) {
    case 'macos':
      return '/Library/Application Support/ClaudeCode/managed-mcp.json'
    case 'linux':
      return '/etc/claude-code/managed-mcp.json'
    case 'windows':
      return String.raw`C:\Program Files\ClaudeCode\managed-mcp.json`
  }
}
