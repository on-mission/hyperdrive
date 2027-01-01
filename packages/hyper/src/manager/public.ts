import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { StoreMigrationProgress } from '../host/store-migrations/stores.js'
import { localSocketRoot } from '../platform/host.js'
import { loginShellEnvironment } from '../platform/login-shell-environment.js'
import type { AnyProvider as Provider } from '../providers/contract.js'
import { createSessionManagerForKeeper } from './index.js'
import { keeperBinaryFor, nodeBinaryFor } from './runtime-pieces.js'
import type { HostTool, HostTools } from './tools.js'

export type { HostToolCall, HostToolCallOf, HostTools } from './tools.js'

/** A message about Hyper's own work, for your logs. */
export type Diagnostic = {
  message: string
  sessionId?: string
  provider?: string
  error?: unknown
}

/** What `createSessionManager()` takes. */
export type SessionManagerOptions<Tools extends readonly HostTool[]> = {
  /** Where sessions and their history are saved. */
  dataDirectory: string
  /** The providers sessions can use, built in or your own. */
  providers: readonly Provider[]
  /**
   * Told of a problem no call returns, such as a cache that could not be
   * written. Without it, Hyper says nothing: it never prints to this
   * process's stdout or stderr.
   */
  report?: (diagnostic: Diagnostic) => void
  /**
   * Read the environment of the person's login shell and merge it into this
   * process's. For an app started from a desktop, which doesn't get what the
   * shell's profile sets.
   */
  loginShellEnvironment?: boolean
  /**
   * The app's own tools. Each follows the harness's permissions unless its
   * declaration says `permission: 'allow'`; see `HostTool.permission`.
   */
  hostTools?: HostTools<Tools>
  /** The Keeper executable. Default: the one in @on-mission/hyperdrive-keeper-<platform>-<arch>; throws not-installed when that is not installed. */
  keeperBinary?: string
  /** The Node that runs workers and relays. Default: this process's executable when it is Node; throws under Electron, Bun or Deno. */
  nodeBinary?: string
  /** Called once when startup catch-up finishes for a session, including failure or agent exit. */
  onCaughtUp?: (event: { sessionId: string }) => void
  /**
   * Called while the session stores this build must bring up to date are
   * migrated at open: first with nothing done, then after each store.
   * `done` and `total` count stores, `doneBytes` and `totalBytes` their size.
   */
  onStoreMigration?: (progress: StoreMigrationProgress) => void
}

/**
 * Opens a data folder and returns its session manager. Finds agents still
 * running there. Starts no agent and no work. One manager at a time can hold
 * a folder.
 */
export const createSessionManager = async <
  const Tools extends readonly HostTool[]
>(
  options: SessionManagerOptions<Tools>
) => {
  const providers = [...options.providers]
  const directory = resolve(options.dataDirectory)
  const socketNamespace = createHash('sha256')
    .update(directory)
    .digest('hex')
    .slice(0, 16)
  return createSessionManagerForKeeper({
    dataDirectory: directory,
    keeperBinary: keeperBinaryFor(options.keeperBinary),
    nodeBinary: nodeBinaryFor(options.nodeBinary),
    socketRoot: localSocketRoot(socketNamespace),
    providers,
    ...(options.loginShellEnvironment === true
      ? {
          holdShell: () =>
            loginShellEnvironment.hold(message => options.report?.({ message }))
        }
      : {}),
    ...(options.hostTools === undefined
      ? {}
      : { hostTools: options.hostTools }),
    ...(options.onCaughtUp === undefined
      ? {}
      : { onCaughtUp: options.onCaughtUp }),
    ...(options.onStoreMigration === undefined
      ? {}
      : { onStoreMigration: options.onStoreMigration }),
    ...(options.report === undefined
      ? {}
      : { report: options.report, startupReport: options.report })
  })
}
