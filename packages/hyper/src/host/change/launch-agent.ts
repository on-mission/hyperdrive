import type { JsonValue } from '../../events/values.js'
import type { KeeperClient } from '../../keeper/client.js'
import type { LaunchSpec } from '../../keeper/protocol.gen.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import type { DurableSessionStore } from '../session-store.js'
import type { ChangeContext } from './context.js'

/** Starts a Keeper and its agent, unless the host cancels its work first. */
export const createLaunchAgent =
  ({ lifecycle, processes }: Pick<ChangeContext, 'lifecycle' | 'processes'>) =>
  (input: {
    directory: string
    store: DurableSessionStore<JsonValue>
    spec: LaunchSpec | Promise<LaunchSpec>
    provider: Provider
  }): Promise<KeeperClient> =>
    lifecycle.duringWork(signal => processes.launch({ ...input, signal }))
export type LaunchAgent = ReturnType<typeof createLaunchAgent>
