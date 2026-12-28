import { isAbsolute } from 'node:path'
import { vendorToolsSchema } from '../../events/session-types.js'
import type { DeclaredToolSet, JsonValue } from '../../events/values.js'
import { unsupportedByProvider } from '../../failure.js'
import type { LaunchSpec } from '../../keeper/port.js'
import type { StartInput } from '../contract.js'
import { ClaudeFailure } from './failure.js'
import { claudeProviderId } from './provider-id.js'
import { clashingServer, hostNameConflict, object } from './state.js'

/** Assemble stdio for the harness process. */
export const claudeLaunch = ({
  settings,
  folder: cwd,
  tools
}: Pick<StartInput<JsonValue>, 'settings' | 'folder'> & {
  tools?: DeclaredToolSet
}): LaunchSpec => {
  if (typeof object(settings['vendorTools'])['helpers'] === 'object')
    throw unsupportedByProvider(
      claudeProviderId,
      'vendorTools',
      'Claude cannot restrict helpers to the foreground in this runtime.'
    )
  const vendorTools = vendorToolsSchema.parse(settings['vendorTools'] ?? {})
  const host = tools?.name ?? 'hyper'
  const clash = clashingServer(object(settings['mcpServers']), host)
  if ((tools?.tools.length ?? 0) > 0 && clash !== undefined)
    throw unsupportedByProvider(
      claudeProviderId,
      'hostTools',
      hostNameConflict(host, clash)
    )
  const command = settings['nodePath']
  const entry = settings['workerPath']
  const sdk = settings['sdkDirectory']
  const env = settings['env']
  if (
    typeof command !== 'string' ||
    !isAbsolute(command) ||
    typeof entry !== 'string' ||
    !isAbsolute(entry) ||
    typeof sdk !== 'string' ||
    !isAbsolute(sdk) ||
    typeof cwd !== 'string' ||
    !isAbsolute(cwd)
  )
    throw ClaudeFailure.thrown(
      'invalid-request',
      'Claude requires absolute node, worker, SDK and workspace paths.'
    )
  if (
    env === null ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    Object.values(env).some(value => typeof value !== 'string')
  )
    throw ClaudeFailure.thrown(
      'invalid-request',
      'Claude requires an explicit process environment.'
    )
  const mcpEnv: Record<string, Record<string, string>> = {}
  for (const [name, raw] of Object.entries(object(settings['mcpServers']))) {
    const value = object(raw)['env']
    if (value === undefined) continue
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.values(value).some(v => typeof v !== 'string')
    )
      throw ClaudeFailure.thrown(
        'invalid-request',
        'Invalid MCP server environment.'
      )
    mcpEnv[name] = value as Record<string, string>
  }
  return {
    command,
    args: [
      entry,
      sdk,
      ...(typeof settings['pathToClaudeCodeExecutable'] === 'string'
        ? [settings['pathToClaudeCodeExecutable']]
        : [])
    ],
    cwd,
    env: {
      ...(env as Record<string, string>),
      ...(vendorTools.memory === 'off'
        ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
        : {}),
      HYPER_CLAUDE_MCP_ENV: JSON.stringify(mcpEnv)
    },
    channels: [{ type: 'stdio', id: 'stdio' }]
  }
}
