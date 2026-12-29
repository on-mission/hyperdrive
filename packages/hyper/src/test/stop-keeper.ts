import { vi } from 'vitest'
import type { KeeperClient } from '../keeper/client.js'

/** A Stop reply precedes process exit and the release of Windows file handles. */
export const stopTestKeeper = async (
  client: KeeperClient,
  graceMs: number
): Promise<void> => {
  let childPid: number | undefined
  try {
    const identity = await client.identify()
    childPid = identity.child?.pid
    const lease = await client.acquire(
      identity.maxEpochSeen + 1,
      identity.protocolVersion
    )
    await client.stop(lease, graceMs)
  } finally {
    client.close()
  }
  if (process.platform !== 'win32') return
  const pids = [client.descriptor.keeper.pid, childPid]
  await vi.waitFor(
    () => {
      for (const pid of pids) {
        if (pid === undefined) continue
        try {
          process.kill(pid, 0)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue
          throw error
        }
        throw new Error(`Fixture process ${pid} has not exited`)
      }
    },
    { timeout: 5_000 }
  )
}
