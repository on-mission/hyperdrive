import { setImmediate } from 'node:timers/promises'
import type { SessionId } from '../events/values.js'

const idlePublishMs = 250
const retryStartMs = 50
const retryMaxMs = 2000
const parked = Symbol('foreground history work')
export const retryHistoryJob = Symbol('history job awaiting repair')

/**
 * Coalesce work by session and keep one background job running at a time.
 * Producers resume from the progress they published before parking. They
 * call check between bounded slices, with all statements and transactions
 * closed. Foreground work never waits on the scheduler.
 */
export const createHistoryJobScheduler = ({
  assertOpen: assertProducerOpen,
  run,
  report
}: {
  assertOpen(): void
  run(id: SessionId, priority: boolean): Promise<'idle' | void>
  report(error: unknown, id: SessionId): void
}) => {
  let closed = false
  let scheduled = false
  let running = false
  const pending = new Map<SessionId, Promise<void>>()
  const prerequisites = new Map<SessionId, Promise<unknown>>()
  const busy = new Map<string, number>()
  const idle = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const dirty = new Set<SessionId>()
  const priority = new Set<SessionId>()
  const quietAt = new Map<SessionId, number>()
  const quietTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const retryTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const retryDelay = new Map<SessionId, number>()
  const assertOpen = () => {
    if (closed) throw new Error('The history job scheduler is closed.')
    assertProducerOpen()
  }

  const foreground = (id: string) => {
    busy.set(id, (busy.get(id) ?? 0) + 1)
    return () => {
      const remaining = (busy.get(id) ?? 1) - 1
      if (remaining > 0) busy.set(id, remaining)
      else {
        busy.delete(id)
        idle.get(id)?.resolve()
        idle.delete(id)
        schedule()
      }
    }
  }

  const waitUntilIdle = async (id: string) => {
    while (busy.has(id)) {
      assertOpen()
      const signal = idle.get(id) ?? Promise.withResolvers<void>()
      idle.set(id, signal)
      await signal.promise
    }
    assertOpen()
  }

  const serial = async <T>(
    id: SessionId,
    work: () => Promise<T>
  ): Promise<T> => {
    assertOpen()
    const previous = pending.get(id)
    const result =
      previous === undefined
        ? work()
        : previous.then(() => {
            assertOpen()
            return work()
          })
    const done = result.then(
      () => {},
      () => {}
    )
    pending.set(id, done)
    void done.then(() => {
      if (pending.get(id) !== done) return
      pending.delete(id)
      schedule()
    })
    return result
  }

  function schedule(): void {
    if (closed || scheduled || running || dirty.size === 0) return
    scheduled = true
    void setImmediate().then(() => {
      scheduled = false
      if (closed) return
      const available = (id: SessionId) =>
        !busy.has(id) &&
        !pending.has(id) &&
        !retryTimers.has(id) &&
        !prerequisites.has(id)
      const id = [...priority, ...dirty].find(available)
      if (id === undefined) return
      running = true
      dirty.delete(id)
      const urgent = priority.delete(id)
      void serial(id, async () => {
        const needsIdle = (await run(id, urgent)) === 'idle'
        if (closed) return
        retryDelay.delete(id)
        if (needsIdle && !quietTimers.has(id)) {
          const timer = setTimeout(
            () => {
              quietTimers.delete(id)
              request(id)
            },
            Math.max(0, (quietAt.get(id) ?? 0) - Date.now())
          )
          quietTimers.set(id, timer)
        }
      })
        .catch(error => {
          if (closed) return
          if (error === parked) dirty.add(id)
          else if (error === retryHistoryJob) {
            const delay = retryDelay.get(id) ?? retryStartMs
            retryDelay.set(id, Math.min(delay * 2, retryMaxMs))
            const timer = setTimeout(() => {
              retryTimers.delete(id)
              request(id)
            }, delay)
            retryTimers.set(id, timer)
          } else report(error, id)
        })
        .finally(() => {
          running = false
          schedule()
        })
    })
  }

  function request(id: SessionId, urgent = false): void {
    if (closed) return
    if (urgent) priority.add(id)
    dirty.add(id)
    schedule()
  }

  return {
    request,
    foreground,
    serial,
    waitUntilIdle,
    check(id: SessionId) {
      assertOpen()
      if (busy.has(id)) throw parked
    },
    parkUntil(id: SessionId, work: Promise<unknown>, urgent: boolean) {
      prerequisites.set(id, work)
      void work.then(
        () => {
          if (prerequisites.get(id) !== work) return
          prerequisites.delete(id)
          request(id, urgent)
        },
        error => {
          if (prerequisites.get(id) !== work) return
          prerequisites.delete(id)
          report(error, id)
          schedule()
        }
      )
    },
    isRunning: (id: SessionId) => pending.has(id),
    isQuiet: (id: SessionId) => Date.now() >= (quietAt.get(id) ?? 0),
    committed(id: SessionId) {
      if (closed) return
      quietAt.set(id, Date.now() + idlePublishMs)
      request(id)
    },
    forget(id: SessionId) {
      prerequisites.delete(id)
      quietAt.delete(id)
      retryDelay.delete(id)
      for (const timers of [quietTimers, retryTimers]) {
        clearTimeout(timers.get(id))
        timers.delete(id)
      }
      priority.delete(id)
      dirty.delete(id)
    },
    async close() {
      closed = true
      prerequisites.clear()
      dirty.clear()
      priority.clear()
      for (const timers of [quietTimers, retryTimers]) {
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
      }
      for (const signal of idle.values()) signal.resolve()
      idle.clear()
      await Promise.all(pending.values())
    }
  }
}
