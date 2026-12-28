import { isAbsolute } from 'node:path'
import { unsupportedByProvider } from '../../failure.js'
import type { LaunchSpec } from '../../keeper/port.js'
import { findExecutable } from '../../platform/index.js'
import type { ProviderAgent, StartInput } from '../contract.js'
import type { ProviderOptions } from '../index.js'
import { ToolSocket } from '../tool-socket.js'
import { antigravityProcessEnvironment } from './environment.js'
import { AntigravityFailure } from './failure.js'
import { antigravityEmptyHostAvailable } from './host-relay.js'
import { antigravityProviderId } from './provider-id.js'
import type { Body, State } from './state.js'
import { planFrom } from './state.js'

export const createLaunchSpec =
  (
    options: Pick<ProviderOptions, 'executable'>
  ): ProviderAgent<State, Body>['launchSpec'] =>
  (input: StartInput<Body>): LaunchSpec => {
    const { executablePath } = input.settings
    const explicit =
      typeof executablePath === 'string' ? executablePath : options.executable
    if (explicit !== undefined && !isAbsolute(explicit))
      throw new Error('Antigravity requires an absolute executable path.')
    if (!isAbsolute(input.folder))
      throw new Error('Antigravity requires an absolute workspace folder.')
    if (
      input.mode === 'fork' &&
      (input.point.kind !== 'latest' || input.ephemeral === true)
    )
      throw unsupportedByProvider(
        antigravityProviderId,
        'fork',
        'Antigravity can fork only from the latest point, and not ephemerally.',
        input.sessionId
      )
    const plan = planFrom(input.settings)
    let executable: string
    try {
      executable = findExecutable({
        name: 'agy',
        homeFolders: ['AppData/Local/agy/bin'],
        ...(explicit === undefined ? {} : { explicitPath: explicit })
      })
    } catch (error) {
      throw AntigravityFailure.thrown('not-installed', error, {
        sessionId: input.sessionId
      })
    }
    return ToolSocket.launch(
      {
        command: executable,
        args: [
          'acp',
          ...(plan.skipPermissions ? ['--dangerously-skip-permissions'] : [])
        ],
        cwd: input.folder,
        env: antigravityProcessEnvironment(),
        channels: [{ type: 'stdio', id: 'stdio' }]
      },
      input,
      {
        includeEmpty:
          input.socketRoot !== undefined &&
          input.tools.name !== undefined &&
          antigravityEmptyHostAvailable(input)
      }
    )
  }
