import { AsyncLocalStorage } from 'node:async_hooks'
import { acquireHostLock, type HostLock } from './host-lock.js'
import { beginStartup } from './startup-phases.js'

/** Whether the host is open, and what is cancelled when it closes. */
export const createLifecycle = (directory: string) => {
  let phase: 'detached' | 'attaching' | 'live' | 'releasing' = 'detached'
  let ownership: HostLock | undefined
  let work = new AbortController()
  const operation = new AsyncLocalStorage<AbortSignal>()
  let attachController: AbortController | undefined
  let openingHost: Promise<unknown> | undefined
  const starts = new Set<Promise<unknown>>()
  const signal = (): AbortSignal => operation.getStore() ?? work.signal
  const duringWork = async <T>(
    action: (signal: AbortSignal) => Promise<T>,
    current = signal()
  ): Promise<T> => {
    current.throwIfAborted()
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(current.reason)
    current.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([
        operation.run(current, action, current),
        cancelled.promise
      ])
    } finally {
      current.removeEventListener('abort', abort)
    }
  }
  const acceptsCommands = () => phase === 'live' || phase === 'attaching'
  return {
    phase: () => phase,
    acceptsCommands,
    ownsFolder: () => ownership !== undefined,
    epoch: () => ownership!.epoch,
    signal,
    hostSignal: (): AbortSignal => work.signal,
    attachSignal: (): AbortSignal | undefined => attachController?.signal,
    runWith: <T>(current: AbortSignal, action: () => T): T =>
      operation.run(current, action),
    duringWork,
    track: async <T>(promise: Promise<T>): Promise<T> => {
      starts.add(promise)
      try {
        return await promise
      } finally {
        starts.delete(promise)
      }
    },
    settled: async (): Promise<void> => {
      await Promise.allSettled(starts)
    },
    open: async <T>(
      lockTimeoutMs: number,
      attach: (current: AbortSignal) => Promise<T>
    ): Promise<T | { heldBy: { pid: number | null } }> => {
      if (phase !== 'detached')
        throw new Error('Keeper host is already attached or attaching.')
      phase = 'attaching'
      const controller = new AbortController()
      attachController = controller
      const task = (async () => {
        const endLease = beginStartup('folder-lease')
        let acquired: Awaited<ReturnType<typeof acquireHostLock>>
        try {
          acquired = await acquireHostLock(
            directory,
            lockTimeoutMs,
            controller.signal
          )
        } finally {
          endLease?.()
        }
        if ('heldBy' in acquired) return acquired
        ownership = acquired.lock
        controller.signal.throwIfAborted()
        const result = await attach(controller.signal)
        if (phase === 'attaching') phase = 'live'
        return result
      })()
      openingHost = task
      try {
        return await task
      } finally {
        openingHost = undefined
        if (phase === 'attaching') {
          ownership?.release()
          ownership = undefined
          phase = 'detached'
        }
      }
    },
    release: async (input: {
      end: () => Promise<void>
      close: () => void
    }): Promise<void> => {
      if (!acceptsCommands()) throw new Error('Keeper host is not attached.')
      phase = 'releasing'
      attachController?.abort()
      await openingHost?.catch(() => undefined)
      try {
        await input.end()
      } finally {
        // No wait here: a send must never see a closed roster and a held lock.
        input.close()
        ownership?.release()
        ownership = undefined
        phase = 'detached'
      }
    },
    whileCancelled: async <T>(
      reason: unknown,
      action: () => Promise<T>
    ): Promise<T> => {
      work.abort(reason)
      try {
        return await action()
      } finally {
        work = new AbortController()
      }
    }
  }
}

export type Lifecycle = ReturnType<typeof createLifecycle>
