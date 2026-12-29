import { readFile } from 'node:fs/promises'
import { constants } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { JsonValue } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import {
  connectKeeper,
  type KeeperClient,
  KeeperIdentityMismatch,
  KeeperSpawnError,
  spawnKeeper
} from '../../keeper/client.js'
import type { Lease } from '../../keeper/port.js'
import type { LaunchSpec } from '../../keeper/protocol.gen.js'
import { type Incarnation, opId, type Seq } from '../../keeper/record.js'
import { KeeperRefusal } from '../../keeper/refusal.js'
import { prepareSocketRoot } from '../../platform/host.js'
import type {
  EndRunningWork,
  AnyProvider as Provider
} from '../../providers/contract.js'
import type { ChangeDiagnostic } from '../change/diagnostic.js'
import type { DurableSessionStore } from '../session-store.js'

export const createKeeperProcesses = (options: {
  keeperBinary: string
  nodeBinary: string
  socketRoot: string
}) => {
  const spawning = new Set<Promise<unknown>>()
  const keeperGone = async (
    directory: string,
    error: unknown
  ): Promise<boolean> => {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
    )
      return true
    if (error instanceof KeeperIdentityMismatch) return error.otherKeeper
    const descriptor = await readFile(
      join(directory, 'keeper.json'),
      'utf8'
    ).catch(() => undefined)
    if (descriptor === undefined) return false
    const pid: unknown = JSON.parse(descriptor)?.keeper?.pid
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 2)
      return false
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'ESRCH'
    }
  }

  const connect = async (
    directory: string,
    signal?: AbortSignal
  ): Promise<KeeperClient | null> => {
    return connectKeeper(directory, signal).catch(async error => {
      signal?.throwIfAborted()
      if (await keeperGone(directory, error)) return null
      throw error
    })
  }

  // Refusals that say the agent can take no more writes.
  const unwritable: ReadonlySet<string> = new Set([
    'child-exited',
    'connection-closed',
    'connection-broken',
    'stalled'
  ])
  // Asks the agent to end what it is running and waits for its answer or
  // its exit, however long that takes, or until the signal aborts. An
  // agent that has exited, or that the request cannot reach, has nothing to
  // wait for. A request the agent is not reading stays queued in the Keeper:
  // that wait ends like any other.
  const endRunningWork = async (
    keeper: KeeperClient,
    lease: Lease,
    incarnation: Incarnation,
    { connection, bytes, ended }: EndRunningWork,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    if (signal?.aborted) return
    // Each stop holds a new epoch, so each asks under its own id.
    const id = opId.send(incarnation, `end-running-work/${lease.epoch}`)
    let from: Seq
    try {
      const receipt = await keeper.write(lease, { connection, opId: id, bytes })
      from = receipt.seq
    } catch (error) {
      if (error instanceof KeeperRefusal && unwritable.has(error.refusal.code))
        return
      throw error
    }
    if (signal?.aborted) return
    const entries = keeper.watch(from)[Symbol.asyncIterator]()
    const leave = () => void entries.return?.().catch(() => undefined)
    signal?.addEventListener('abort', leave, { once: true })
    try {
      for (;;) {
        const next = await entries.next()
        if (next.done || signal?.aborted) return
        if (next.value.type !== 'entry') continue
        const { entry } = next.value
        if (entry.kind === 'exit' || ended(entry)) return
        if (
          entry.kind === 'write-outcome' &&
          entry.opId === id &&
          entry.outcome !== 'written'
        )
          return
      }
    } catch (error) {
      // Leaving the watch at an abort can fail its pending read.
      if (!signal?.aborted) throw error
    } finally {
      signal?.removeEventListener('abort', leave)
      leave()
    }
  }

  // A stopped Keeper replies before it exits, and until then a connection to
  // it can open and close unanswered. It removes its socket just before exiting.
  const exit = async (pid: number): Promise<void> => {
    for (;;) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH')
          return
        throw error
      }
      await delay(10)
    }
  }

  const stop = async (
    keeper: KeeperClient,
    diagnostic?: ChangeDiagnostic,
    provider?: Provider,
    signal?: AbortSignal
  ): Promise<void> => {
    const sent = diagnostic?.('keeper-stop')
    let identity: Awaited<ReturnType<KeeperClient['identify']>>
    try {
      identity = await keeper.identify()
      const lease = await keeper.acquire(
        identity.maxEpochSeen + 1,
        identity.protocolVersion
      )
      const request =
        identity.child === null ? undefined : provider?.agent.endRunningWork?.()
      // The Keeper stop follows the wait however the wait ends.
      try {
        if (request !== undefined)
          await endRunningWork(
            keeper,
            lease,
            identity.incarnation as Incarnation,
            request,
            signal
          )
      } finally {
        await keeper.stop(lease, 250)
      }
      sent?.()
    } catch (error) {
      sent?.('error', error)
      throw error
    }
    const exited = diagnostic?.('keeper-exit')
    try {
      await exit(identity.keeper.pid)
      exited?.()
    } catch (error) {
      exited?.('error', error)
      throw error
    }
  }

  // Ends a Keeper whose agent has exited, under the lease that saw it exit.
  const stopEnded = async (
    keeper: KeeperClient,
    lease: Lease
  ): Promise<void> => {
    await keeper.stop(lease, 0)
    await exit(keeper.descriptor.keeper.pid)
  }

  const launch = async (input: {
    directory: string
    store: DurableSessionStore<JsonValue>
    spec: LaunchSpec | Promise<LaunchSpec>
    provider: Provider
    signal: AbortSignal
  }): Promise<KeeperClient> => {
    const { directory, store, provider, signal } = input
    const { incarnation, sessionId } = store.definition
    const spec = await input.spec
    await prepareSocketRoot(options.socketRoot)
    signal.throwIfAborted()
    store.recordAgentLaunch(provider.agent.takeoverVersion)
    const startup = spawnKeeper({
      keeperBinary: options.keeperBinary,
      launch: spec,
      incarnation,
      sessionDirectory: directory,
      socketRoot: options.socketRoot,
      diagnosticLog: join(directory, 'keeper.log'),
      recordCapBytes: null
    }).then(async keeper => {
      // Part of the launch: until this stop is over the launch has not
      // settled, and nothing else may stop the same Keeper.
      if (signal.aborted) {
        await stop(keeper).catch(() => undefined)
        keeper.close()
        signal.throwIfAborted()
      }
      return keeper
    })
    spawning.add(startup)
    try {
      return await startup
    } catch (error) {
      if (
        error instanceof KeeperSpawnError &&
        error.result.type === 'exec-failed'
      ) {
        const nodeBinaryFailed =
          error.result.osError === constants.errno.ENOENT &&
          spec.command === options.nodeBinary
        throw new HyperFailure(
          nodeBinaryFailed
            ? 'provider-unavailable'
            : error.result.osError === constants.errno.ENOENT
              ? 'not-installed'
              : 'provider-unavailable',
          nodeBinaryFailed
            ? `Hyper could not start the configured Node program at ${options.nodeBinary}: ${error.message}`
            : error.message,
          {
            provider: provider.id,
            sessionId,
            ...(error.result.osError === null
              ? {}
              : { vendorCode: error.result.osError }),
            raw: error.result,
            ...(nodeBinaryFailed ? { cause: error } : {})
          }
        )
      }
      signal.throwIfAborted()
      throw new HyperFailure(
        'hyper-unavailable',
        error instanceof Error ? error.message : String(error),
        {
          sessionId,
          cause: error
        }
      )
    } finally {
      spawning.delete(startup)
    }
  }

  return {
    connect,
    launch,
    stop,
    stopEnded,
    launchesSettled: async (): Promise<void> => {
      await Promise.allSettled(spawning)
    }
  }
}

export type KeeperProcesses = ReturnType<typeof createKeeperProcesses>
