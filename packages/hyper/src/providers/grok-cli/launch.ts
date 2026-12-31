import type { DeclaredToolSet, SessionSettings } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import { findExecutable } from '../../platform/index.js'
import type { ProviderAgent } from '../contract.js'
import { ToolSocket } from '../tool-socket.js'
import { grokProcessEnvironment } from './environment.js'
import type { Body, State } from './state.js'
import { choice, record, text } from './state.js'

/** Known permission levels and their Grok names. */
const permissionModes: Record<string, string> = {
  supervised: 'default',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  full: 'bypassPermissions'
}

export const permissionMode = (permission: unknown): string => {
  if (permission === undefined || permission === null) return 'default'
  const value = String(permission)
  return Object.hasOwn(permissionModes, value) ? permissionModes[value]! : value
}

/** The model id on `--model` and `session/set_model`. Null when the caller set none. */
export const vendorModel = (settings: SessionSettings): string | null => {
  const model = text(settings['model'])
  if (model === null) return null
  const speed = choice(settings, 'speed')
  return speed === undefined || speed === null || speed === 'standard'
    ? model
    : `${model}-${String(speed)}`
}

/**
 * Grok's own allow rule for each selected host tool the consumer declared
 * `permission: 'allow'`. A tool with any other value gets none, so Grok's
 * permissions decide it. Hyper never answers an approval itself.
 */
export const hostToolAllows = (tools: DeclaredToolSet): string[] => {
  const server = tools.name
  if (server === undefined || !ruleSafe(server)) return []
  return tools.tools.flatMap(tool =>
    tool.permission === 'allow' && ruleSafe(tool.name)
      ? ['--allow', `MCPTool(${server}__${tool.name})`]
      : []
  )
}

/**
 * A name Grok's rule syntax takes as itself. Another character (`)` ends the
 * rule, `*` widens it) gets no rule, so the tool is left to Grok's own
 * permissions. Hyper does not limit tool names.
 */
const ruleSafe = (name: string): boolean => /^[A-Za-z0-9_-]+$/.test(name)

export const launchArgs = (
  settings: SessionSettings,
  check = false,
  allows: readonly string[] = []
): string[] => {
  for (const key of check
    ? Object.keys(record(settings['settings']) ?? {})
    : []) {
    if (
      key !== 'permission' &&
      key !== 'effort' &&
      key !== 'speed' &&
      !(key === 'interaction' && choice(settings, key) === 'default')
    )
      throw new HyperFailure(
        'invalid-request',
        `Grok has no place for setting "${key}".`,
        { provider: 'grok' }
      )
  }
  const permission = choice(settings, 'permission')
  const mode = permissionMode(permission)
  const effort = choice(settings, 'effort')
  const vendor = vendorModel(settings)
  return [
    '--permission-mode',
    mode,
    ...(permission === 'full' ? ['--always-approve'] : []),
    ...allows,
    'agent',
    ...(vendor === null ? [] : ['--model', vendor]),
    ...(effort === undefined || effort === null
      ? []
      : ['--reasoning-effort', String(effort)]),
    '--no-leader',
    'stdio'
  ]
}

const strippedEnvironment = (
  settings: SessionSettings,
  home: string | undefined
): Record<string, string> => {
  const extra = record(settings['env']) ?? {}
  const added: Record<string, string> = {}
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') added[key] = value
  }
  if (home !== undefined) added['GROK_HOME'] = home
  return grokProcessEnvironment(added)
}

export const createLaunchSpec =
  (options: {
    executable?: string
    home?: string
  }): ProviderAgent<State, Body>['launchSpec'] =>
  input => {
    const vendorTools = record(input.settings['vendorTools'])
    const explicit =
      text(input.settings['executablePath']) ?? options.executable
    return ToolSocket.launch(
      {
        command: findExecutable({
          name: 'grok',
          homeFolders: ['.grok/bin'],
          ...(explicit === undefined ? {} : { explicitPath: explicit })
        }),
        args: launchArgs(input.settings, false, hostToolAllows(input.tools)),
        env: {
          ...strippedEnvironment(input.settings, options.home),
          ...(vendorTools?.['memory'] === 'off' ? { GROK_MEMORY: '0' } : {}),
          ...(vendorTools?.['questions'] === 'off'
            ? { GROK_ASK_USER_QUESTION: '0' }
            : {})
        },
        cwd: input.folder,
        channels: [{ type: 'stdio', id: 'stdio' }]
      },
      input,
      {
        includeEmpty:
          input.tools.name !== undefined && input.socketRoot !== undefined
      }
    )
  }
