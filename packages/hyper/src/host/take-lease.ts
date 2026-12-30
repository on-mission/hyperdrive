import type { KeeperPort, Lease } from '../keeper/port.js'
import { KeeperRefusal } from '../keeper/refusal.js'
import type { KeeperIdentity } from '../platform/keeper-process.js'

/**
 * Takes the lease from whoever holds it. Keeper can still grant the request of
 * a connection that closed before its reply, and between the two calls here
 * that makes the epoch stale, so this asks again with a newer one.
 */
export const takeLease = async (
  keeper: Pick<KeeperPort, 'identify' | 'acquire'>
): Promise<{ identity: KeeperIdentity; lease: Lease }> => {
  for (;;) {
    const identity = await keeper.identify()
    const { maxEpochSeen, protocolVersion } = identity
    try {
      const lease = await keeper.acquire(maxEpochSeen + 1, protocolVersion)
      return { identity, lease }
    } catch (error) {
      if (
        !(error instanceof KeeperRefusal) ||
        error.refusal.code !== 'stale-epoch' ||
        error.refusal.maxEpochSeen <= maxEpochSeen
      )
        throw error
    }
  }
}
