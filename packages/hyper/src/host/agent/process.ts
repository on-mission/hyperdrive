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
  openClient,
  spawnKeeper
} from '../../keeper/client.js'
import type { Lease } from '../../keeper/port.js'
import type { LaunchSpec } from '../../keeper/protocol.gen.js'
import { type Incarnation, opId, type Seq } from '../../keeper/record.js'
import { KeeperRefusal } from '../../keeper/refusal.js'
import { prepareSocketRoot } from '../../platform/host.js'
import { identifyProcess, processPresence } from '../../platform/index.js'
import {
  type KeeperDescriptor,
  processView
} from '../../platform/keeper-process.js'
import type {
  EndRunningWork,
  AnyProvider as Provider
} from '../../providers/contract.js'
import type { ChangeDiagnostic } from '../change/diagnostic.js'
import type { DurableSessionStore } from '../session-store.js'
import { settledBefore } from '../settled-before.js'

export const createKeeperProcesses = (options: {
  keeperBinary: string
  nodeBinary: string
  socketRoot: string
}) => {
  const spawning = new Set<Promise<unknown>>()
  // Stops asked of Keepers whose agents have exited, by folder.
  const ending = new Map<string, Promise<void>>()
  // Keepers that acknowledged a stop and may still be exiting, by folder.
  const stopped = new Map<string, KeeperDescriptor>()
  const folders = new WeakMap<KeeperClient, string>()

  // Whether a failed connection shows the Keeper gone from its address:
  // nothing is there, or another Keeper answered.
  const addressLeft = (error: unknown): boolean =>
    error instanceof KeeperIdentityMismatch
      ? error.otherKeeper
      : error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
  const keeperGone = async (
    directory: string,
    error: unknown
  ): Promise<boolean> => {
    if (addressLeft(error)) return true
    if (error instanceof KeeperIdentityMismatch) return false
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

  const releasedEarly = () =>
    new HyperFailure(
      'hyper-unavailable',
      'The session manager was released before a stopped Keeper exited.'
    )

  // A stopped Keeper replies before it exits, and until then a connection to
  // it can open and close unanswered. Its pid can pass to another process, so
  // a pid still in use is checked: another Keeper answers at the address, or
  // nothing does and the process started at another time.
  const exit = async (
    descriptor: KeeperDescriptor,
    signal?: AbortSignal
  ): Promise<void> => {
    let silent = false
    for (;;) {
      if (signal?.aborted) throw releasedEarly()
      if (processPresence(descriptor.keeper.pid) === 'absent') return
      if (silent) {
        // Reading a start time runs a program, so only a Keeper that has left
        // its address and is still not gone gets here.
        const owner = processView(descriptor.keeper)
        if (owner !== null && (await identifyProcess(owner)) === 'dead') return
      } else {
        try {
          const client = await openClient(descriptor, signal)
          client.close()
        } catch (error) {
          if (error instanceof KeeperIdentityMismatch && error.otherKeeper)
            return
          silent = addressLeft(error)
        }
      }
      await delay(10)
    }
  }

  /** Waits until a Keeper that was stopped in this folder has exited. */
  const exited = async (
    directory: string,
    signal?: AbortSignal
  ): Promise<void> => {
    const asked = ending.get(directory)
    if (asked !== undefined && !(await settledBefore(asked, signal)))
      throw releasedEarly()
    const descriptor = stopped.get(directory)
    if (descriptor === undefined) return
    await exit(descriptor, signal)
    if (stopped.get(directory) === descriptor) stopped.delete(directory)
  }

  const connect = async (
    directory: string,
    signal?: AbortSignal
  ): Promise<KeeperClient | null> => {
    await exited(directory, signal)
    try {
      const keeper = await connectKeeper(directory, signal)
      if (keeper !== null) folders.set(keeper, directory)
      return keeper
    } catch (error) {
      signal?.throwIfAborted()
      if (await keeperGone(directory, error)) return null
      throw error
    }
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

  /** Stops a Keeper and its agent, as far as the Keeper's acknowledgement. */
  const requestStop = async (
    keeper: KeeperClient,
    provider?: Provider,
    signal?: AbortSignal
  ): Promise<void> => {
    const identity = await keeper.identify()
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
  }

  /**
   * Stops a Keeper and waits until it has exited. `signal` ends the wait for
   * the agent's running work, `released` the wait for the exit. After that the
   * next connect to the folder waits instead.
   */
  const stop = async (
    keeper: KeeperClient,
    diagnostic?: ChangeDiagnostic,
    provider?: Provider,
    signal?: AbortSignal,
    released?: AbortSignal
  ): Promise<void> => {
    const sent = diagnostic?.('keeper-stop')
    try {
      await requestStop(keeper, provider, signal)
      sent?.()
    } catch (error) {
      sent?.('error', error)
      throw error
    }
    const { descriptor } = keeper
    const directory = folders.get(keeper)
    if (directory !== undefined) stopped.set(directory, descriptor)
    const left = diagnostic?.('keeper-exit')
    try {
      await exit(descriptor, released)
      if (directory !== undefined && stopped.get(directory) === descriptor)
        stopped.delete(directory)
      left?.()
    } catch (error) {
      left?.('error', error)
      throw error
    }
  }

  /**
   * Stops a Keeper whose agent has exited, unless `abort` says before the stop
   * is sent that someone else now ends it. It asks over its own connection: an
   * abort closes the agent's, and could lose the reply to a stop that was
   * carried out. It does not wait for the Keeper to exit, and an abort ends its
   * wait for the reply, so a pump can always finish. The next connect to the
   * folder waits instead. False when the stop failed before any abort.
   */
  const stopEnded = async (
    directory: string,
    abort: AbortSignal,
    released: AbortSignal | undefined
  ): Promise<boolean> => {
    if (abort.aborted) return true
    let failed = false
    const work = (async () => {
      const keeper = await connectKeeper(directory, released)
      if (keeper === null) return
      const close = () => keeper.close()
      released?.addEventListener('abort', close, { once: true })
      try {
        if (released?.aborted) return
        const { maxEpochSeen, protocolVersion } = await keeper.identify()
        const lease = await keeper.acquire(maxEpochSeen + 1, protocolVersion)
        // Whoever ends the agent since then saves its last rows first.
        if (abort.aborted) return
        await keeper.stop(lease, 0)
        stopped.set(directory, keeper.descriptor)
      } finally {
        released?.removeEventListener('abort', close)
        close()
      }
    })()
    // One that fails leaves its Keeper to the next connect.
    const over = work
      .catch(() => {
        failed = true
      })
      .finally(() => {
        if (ending.get(directory) === over) ending.delete(directory)
      })
    ending.set(directory, over)
    await settledBefore(over, abort)
    return !failed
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
      // Part of the launch: nothing else may stop this Keeper until the
      // launch has settled.
      if (signal.aborted) {
        await requestStop(keeper).then(
          () => stopped.set(directory, keeper.descriptor),
          () => undefined
        )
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
    exited,
    launch,
    stop,
    stopEnded,
    launchesSettled: async (): Promise<void> => {
      await Promise.allSettled(spawning)
    }
  }
}

export type KeeperProcesses = ReturnType<typeof createKeeperProcesses>
