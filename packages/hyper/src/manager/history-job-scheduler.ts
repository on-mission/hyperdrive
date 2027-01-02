import type { SessionId } from '../events/values.js'
import { backgroundTurn } from '../host/time-slice.js'

const idlePublishMs = 250
const retryStartMs = 50
const retryMaxMs = 2000
// Preferred jobs that can run in a row while another job waits.
const preferredRuns = 8
const parked = Symbol('foreground history work')
const parkedForAdmission = Symbol('foreground store admission')
export const isParkedHistoryJob = (error: unknown) =>
  error === parked || error === parkedForAdmission
export const retryHistoryJob = Symbol('history job awaiting repair')

/**
 * Coalesce work by session and keep one background job running at a time.
 * Producers resume from the progress they published before parking. They
 * call check between bounded slices, with all statements and transactions
 * closed. Foreground work never waits on the scheduler, and a job starts
 * only when no read is waiting for its turn. Preferred jobs go first, but a
 * session that is always ready again cannot keep the others from running:
 * run is told when a job was given a turn ahead of them.
 */
export const createHistoryJobScheduler = ({
  assertOpen: assertProducerOpen,
  run,
  prefer,
  report
}: {
  assertOpen(): void
  run(
    id: SessionId,
    priority: boolean,
    ownTurn: boolean
  ): Promise<'idle' | 'again' | void>
  prefer?(id: SessionId): boolean
  report(error: unknown, id: SessionId): void
}) => {
  let closed = false
  let scheduled = false
  let running = false
  let admissions = 0
  let preferredInRow = 0
  const pending = new Map<SessionId, Promise<void>>()
  const busy = new Map<string, number>()
  const idle = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const dirty = new Set<SessionId>()
  const priority = new Set<SessionId>()
  const awaitingAdmission = new Set<SessionId>()
  const held = new Map<SessionId, Promise<unknown>>()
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

  const allIdle = () => busy.size === 0 && admissions === 0
  const available = (id: SessionId) =>
    !busy.has(id) &&
    !pending.has(id) &&
    !held.has(id) &&
    !retryTimers.has(id) &&
    (!awaitingAdmission.has(id) || allIdle() || prefer?.(id) === true)
  const preferred = (id: SessionId) => available(id) && prefer?.(id) === true

  function schedule(): void {
    if (closed || scheduled || running || dirty.size === 0) return
    scheduled = true
    void backgroundTurn().then(() => {
      scheduled = false
      if (closed) return
      const waiting = [...dirty].find(id => available(id) && !preferred(id))
      const urgentId = [...priority].find(available)
      const ownTurn =
        urgentId === undefined &&
        waiting !== undefined &&
        preferredInRow >= preferredRuns
      const id =
        urgentId ??
        (ownTurn ? waiting : ([...dirty].find(preferred) ?? waiting))
      if (id === undefined) return
      preferredInRow =
        waiting !== undefined && preferred(id) ? preferredInRow + 1 : 0
      running = true
      dirty.delete(id)
      awaitingAdmission.delete(id)
      const urgent = priority.delete(id)
      void serial(id, async () => {
        const next = await run(id, urgent, ownTurn)
        if (closed) return
        // A job that only gave way keeps its delay for the next retry.
        if (next !== 'again') retryDelay.delete(id)
        if (next === 'again') request(id)
        if (next === 'idle' && !quietTimers.has(id)) {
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
          if (isParkedHistoryJob(error)) {
            if (error === parkedForAdmission) awaitingAdmission.add(id)
            dirty.add(id)
          } else if (error === retryHistoryJob) {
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

  /** Keeps a session's jobs waiting for work that others need not wait for. */
  function hold(id: SessionId, work: Promise<unknown>): void {
    held.set(id, work)
    const release = () => {
      if (held.get(id) !== work) return
      held.delete(id)
      schedule()
    }
    work.then(release, release)
  }

  function request(id: SessionId, urgent = false): void {
    if (closed) return
    if (urgent) priority.add(id)
    dirty.add(id)
    // A rest ends as soon as any job asks to run, so it never delays one.
    for (const wake of [...rests]) wake()
    schedule()
  }

  /** Ends the rests in progress. */
  const rests = new Set<() => void>()

  return {
    request,
    foreground,
    foregroundAdmission() {
      admissions++
      return () => {
        admissions--
        if (allIdle()) schedule()
      }
    },
    checkAdmission() {
      assertOpen()
      if (!allIdle()) throw parkedForAdmission
    },
    serial,
    hold,
    /**
     * Whether no job other than `id` is queued. A rest is only taken then, so
     * it never makes queued work wait.
     */
    isAlone(id: SessionId): boolean {
      for (const other of dirty) if (other !== id) return false
      for (const other of priority) if (other !== id) return false
      return true
    },
    /**
     * Waits `ms`, or until another job is requested, whichever is first. The
     * slot is still held: the caller keeps its state and resumes after this.
     */
    rest(ms: number): Promise<void> {
      // After close nothing rests: a timer armed now would outlive the job.
      if (closed) return Promise.resolve()
      return new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          rests.delete(done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        rests.add(done)
      })
    },
    /** Gives this job up until the work settles, then runs it again. */
    parkUntil(id: SessionId, work: Promise<unknown>): never {
      hold(id, work)
      throw parked
    },
    waitUntilIdle,
    check(id: SessionId) {
      assertOpen()
      if (busy.has(id)) throw parked
    },
    hasUrgentWork: () =>
      [...priority].some(available) || [...dirty].some(preferred),
    /** Sessions waiting for a job, whether or not one may run now. */
    queued: (): number => new Set([...dirty, ...priority]).size,
    isRunning: (id: SessionId) => pending.has(id),
    isQuiet: (id: SessionId) => Date.now() >= (quietAt.get(id) ?? 0),
    committed(id: SessionId) {
      if (closed) return
      quietAt.set(id, Date.now() + idlePublishMs)
      request(id)
    },
    forget(id: SessionId) {
      quietAt.delete(id)
      retryDelay.delete(id)
      for (const timers of [quietTimers, retryTimers]) {
        clearTimeout(timers.get(id))
        timers.delete(id)
      }
      priority.delete(id)
      awaitingAdmission.delete(id)
      held.delete(id)
      dirty.delete(id)
    },
    async close() {
      closed = true
      for (const wake of [...rests]) wake()
      dirty.clear()
      priority.clear()
      awaitingAdmission.clear()
      held.clear()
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
