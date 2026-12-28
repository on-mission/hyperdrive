import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { JsonValue } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { LaunchSpec } from '../../keeper/port.js'
import type { ProviderAgent, StartInput } from '../contract.js'
import { ToolSocket } from '../tool-socket.js'
import { CursorFailure } from './failure.js'
import {
  HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE,
  localModelCatalogFilePath,
  localModelCatalogLaunchEnv
} from './local-model-catalog.js'
import type { SdkModel } from './model-id.js'
import { cursorPermissionLevel } from './model-selection.js'
import {
  resolveInstalledSdk,
  sdkInstalled,
  sdkSupportsToolApproval
} from './sdk-install.js'
import { acceptEditsRequiresSdkMessage } from './sdk-worker.js'
import type { Body, State } from './state.js'
import { object } from './state.js'
import { workerEnvironment } from './worker-client.js'

export type CursorKeeperLaunch = {
  workerPath: string
  sdkDirectory: string
  env: Record<string, string>
}
const keeperLaunches = new WeakMap<object, () => Promise<CursorKeeperLaunch>>()

/** @internal Register keeper worker launch for the Cursor agent. */
export const registerCursorKeeperLaunch = (
  provider: object,
  launch: () => Promise<CursorKeeperLaunch>
): void => {
  keeperLaunches.set(provider, launch)
}

/** @internal Resolves the worker launch for the Cursor keeper agent. */
export const resolveCursorKeeperLaunch = (provider: {
  id: string
}): Promise<CursorKeeperLaunch> => {
  const launch = keeperLaunches.get(provider)
  if (launch === undefined)
    throw new HyperFailure('invalid-request', 'Unknown provider.', {
      provider: provider.id
    })
  return launch()
}

/** Assemble stdio for the Cursor worker process. */
export const cursorLaunch = ({
  settings,
  folder: cwd,
  nodeBinary
}: Pick<
  StartInput<JsonValue>,
  'settings' | 'folder' | 'nodeBinary'
>): LaunchSpec => {
  const command = nodeBinary
  const entry = settings['workerPath']
  const sdkDirectoryPath = settings['sdkDirectory']
  const sdkEntryPath = settings['sdkEntry']
  const env = settings['env']
  if (
    typeof command !== 'string' ||
    !isAbsolute(command) ||
    typeof entry !== 'string' ||
    !isAbsolute(entry) ||
    typeof sdkDirectoryPath !== 'string' ||
    !isAbsolute(sdkDirectoryPath) ||
    typeof sdkEntryPath !== 'string' ||
    !isAbsolute(sdkEntryPath) ||
    typeof cwd !== 'string' ||
    !isAbsolute(cwd)
  )
    throw CursorFailure.thrown('invalid-request', undefined, {
      message: 'Cursor requires absolute node, worker, SDK and workspace paths.'
    })
  if (
    env === null ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    Object.values(env).some(value => typeof value !== 'string')
  )
    throw CursorFailure.thrown('invalid-request', undefined, {
      message: 'Cursor requires an explicit process environment.'
    })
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
      throw CursorFailure.thrown('invalid-request', undefined, {
        message: 'Invalid MCP server environment.'
      })
    mcpEnv[name] = value as Record<string, string>
  }
  const loadedSdkVersion = settings['loadedSdkVersion']
  const versionArg =
    typeof loadedSdkVersion === 'string' && loadedSdkVersion.length > 0
      ? loadedSdkVersion
      : undefined
  return {
    command,
    args: [
      entry,
      sdkEntryPath,
      ...(versionArg === undefined ? [] : [versionArg])
    ],
    cwd,
    env: {
      ...(env as Record<string, string>),
      HYPER_CURSOR_MCP_ENV: JSON.stringify(mcpEnv)
    },
    channels: [{ type: 'stdio', id: 'stdio' }]
  }
}

export const launchWithCatalogue = async (
  input: Parameters<ProviderAgent<State, Body>['launchSpec']>[0],
  provider: { id: string },
  sdkRowsForAgentLaunch: () => readonly SdkModel[]
): Promise<LaunchSpec> => {
  const launch = await resolveCursorKeeperLaunch(provider)
  const resolved = resolveInstalledSdk(launch.sdkDirectory)
  if (
    cursorPermissionLevel(input.settings) === 'accept-edits' &&
    !sdkSupportsToolApproval(resolved.version)
  )
    throw CursorFailure.thrown('invalid-request', undefined, {
      message: acceptEditsRequiresSdkMessage
    })
  const env = { ...launch.env }
  try {
    const rows = sdkRowsForAgentLaunch()
    const catalogEnv = localModelCatalogLaunchEnv(launch.sdkDirectory, rows)
    Object.assign(
      env,
      catalogEnv ?? {
        [HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE]: localModelCatalogFilePath(
          launch.sdkDirectory
        )
      }
    )
  } catch {
    /* The SDK can run without local catalogue metadata. */
  }
  const spec = await cursorLaunch({
    settings: {
      ...input.settings,
      ...launch,
      env,
      sdkEntry: resolved.entry,
      loadedSdkVersion: resolved.version
    },
    folder: input.folder,
    nodeBinary: input.nodeBinary
  })
  // Keeper holds the socket of Hyper's MCP server for 'harness' host tools,
  // whenever the consumer has host tools: the set can change later.
  return input.tools.name !== undefined && input.socketRoot !== undefined
    ? ToolSocket.launch(spec, input, { includeEmpty: true })
    : spec
}

export const workerLaunch = async (
  directory: string
): Promise<CursorKeeperLaunch> => {
  if (!sdkInstalled(directory))
    throw new HyperFailure('not-installed', 'Cursor SDK is not installed.')
  const workerPath = fileURLToPath(
    new URL('./cursor-worker-main.js', import.meta.url)
  )
  return {
    workerPath,
    sdkDirectory: directory,
    env: workerEnvironment()
  }
}
