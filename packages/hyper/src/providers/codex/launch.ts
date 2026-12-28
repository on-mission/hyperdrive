import { isAbsolute } from 'node:path'
import { vendorToolsSchema } from '../../events/session-types.js'
import type { JsonValue } from '../../events/values.js'
import { unsupportedByProvider } from '../../failure.js'
import type { LaunchSpec } from '../../keeper/port.js'
import type { ProviderAgent, StartInput } from '../contract.js'
import { ToolSocket } from '../tool-socket.js'
import { CodexFailure } from './failure.js'
import { codexEmptyHostAvailable } from './host-relay.js'
import { codexProviderId } from './provider-id.js'
import type { Body, State } from './state.js'

/** Assemble stdio for the harness process. */
export const codexLaunch = ({
  settings,
  folder: cwd
}: Pick<StartInput<JsonValue>, 'settings' | 'folder'>): LaunchSpec => {
  const savedTools = settings['vendorTools']
  if (
    savedTools !== null &&
    typeof savedTools === 'object' &&
    !Array.isArray(savedTools) &&
    typeof Reflect.get(savedTools, 'helpers') === 'object'
  )
    throw unsupportedByProvider(
      codexProviderId,
      'vendorTools',
      'Codex cannot restrict helpers to the foreground.'
    )
  vendorToolsSchema.parse(settings['vendorTools'] ?? {})
  const executable = settings['executablePath']
  const env = settings['env']
  if (typeof executable !== 'string' || !isAbsolute(executable))
    throw CodexFailure.thrown(
      'invalid-request',
      'Codex requires an absolute executable path.'
    )
  if (typeof cwd !== 'string' || !isAbsolute(cwd))
    throw CodexFailure.thrown(
      'invalid-request',
      'Codex requires an absolute workspace folder.'
    )
  if (
    env === null ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    Object.values(env).some(value => typeof value !== 'string')
  )
    throw CodexFailure.thrown(
      'invalid-request',
      'Codex requires an explicit process environment.'
    )
  return {
    command: executable,
    args: ['--no-daemon', 'app-server', '--listen', 'stdio://'],
    cwd,
    env: env as Record<string, string>,
    channels: [{ type: 'stdio', id: 'stdio' }]
  }
}

export const createLaunchSpec =
  (
    launchSpec: ProviderAgent<State, Body>['launchSpec']
  ): ProviderAgent<State, Body>['launchSpec'] =>
  async input => {
    return ToolSocket.launch(await launchSpec(input), input, {
      includeEmpty:
        input.tools.name !== undefined && codexEmptyHostAvailable(input)
    })
  }
