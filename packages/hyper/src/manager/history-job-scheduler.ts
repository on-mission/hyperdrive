import type { SessionId } from '../events/values.js'
import { backgroundTurn } from '../host/time-slice.js'

const idlePublishMs = 250
const retryStartMs = 50
const retryMaxMs = 2000
// Preferred jobs that can run in a row while another job waits.
const preferredRuns = 8
const parked = Symbol('foreground history work')
const parkedForAdmission = Symbol('foreground store admission')
/** How a job's rest ended. */
type RestEnd = 'timer' | 'close' | 'read' | 'abandon'
/** A job whose session was forgotten while it rested: it ends without a report. */
export const abandonedHistoryJob = Symbol('history job of a forgotten session')
export const isParkedHistoryJob = (error: unknown) =>
  error === parked ||
  error === parkedForAdmission ||
  error === abandonedHistoryJob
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
  // The job holding the slot, if any. One job runs at a time.
  let slotOwner: SessionId | undefined
  let admissions = 0
  // Jobs that gave the slot up for a rest, by session, and how each ends it.
  // How a rest ends: by its timer or a close (the job may resume), by a read
  // for its session (the job parks now), or by forgetting the session.
  const sleeping = new Map<SessionId, (outcome: RestEnd) => void>()
  // Jobs waiting to get the slot back after a rest. A session has one job at a
  // time, so one entry per session; the map keeps the order they asked in.
  const resumes = new Map<
    SessionId,
    { grant(): void; reject(error: unknown): void }
  >()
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
    // A read or send waits on the session's chain, so a rest ends for it.
    sleeping.get(id as SessionId)?.('read')
    // A job queued to resume parks as well, so its chain is not held for a read.
    cancelResume(id as SessionId, parked)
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
  // Drops the queued resume of `id`, if any, and rejects it. Constant work.
  const cancelResume = (id: SessionId, error: unknown) => {
    const entry = resumes.get(id)
    if (entry === undefined) return
    resumes.delete(id)
    entry.reject(error)
  }
  const available = (id: SessionId) =>
    !busy.has(id) &&
    !pending.has(id) &&
    !held.has(id) &&
    !retryTimers.has(id) &&
    (!awaitingAdmission.has(id) || allIdle() || prefer?.(id) === true)
  const preferred = (id: SessionId) => available(id) && prefer?.(id) === true

  function schedule(): void {
    if (
      closed ||
      scheduled ||
      slotOwner !== undefined ||
      (dirty.size === 0 && resumes.size === 0)
    )
      return
    scheduled = true
    void backgroundTurn().then(() => {
      scheduled = false
      if (closed) return
      // A job that rested gets the slot back before any new job starts.
      // A resume is permission to run background work again, so it waits for the
      // whole host to be idle, as a job parked for admission does.
      const next = allIdle() ? resumes.entries().next() : undefined
      if (next !== undefined && !next.done) {
        const [id, entry] = next.value
        resumes.delete(id)
        slotOwner = id
        entry.grant()
        return
      }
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
      slotOwner = id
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
          if (error === abandonedHistoryJob) return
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
          if (slotOwner === id) slotOwner = undefined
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

  /** Waits in order for the slot; after close there is none to wait for. */
  function regain(id: SessionId): Promise<void> {
    if (closed) return Promise.resolve()
    return new Promise<void>((grant, reject) => {
      resumes.get(id)?.reject(parked)
      resumes.set(id, { grant, reject })
      schedule()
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
    foregroundAdmission() {
      admissions++
      return () => {
        admissions--
        schedule()
      }
    },
    checkAdmission() {
      assertOpen()
      if (!allIdle()) throw parkedForAdmission
    },
    serial,
    hold,
    /**
     * Gives the slot up for `ms`, so other queued work runs, then waits for it
     * back. The job keeps its state and its session's chain, so nothing else of
     * that session starts meanwhile. A read or send for the session ends the
     * rest early; a forgotten session's job is abandoned.
     */
    yieldSlot(id: SessionId, ms: number): Promise<void> {
      if (closed || slotOwner !== id) return Promise.resolve()
      slotOwner = undefined
      schedule()
      return new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const end = (outcome: RestEnd) => {
          clearTimeout(timer)
          sleeping.delete(id)
          if (outcome === 'read') reject(parked)
          else if (outcome === 'abandon') reject(abandonedHistoryJob)
          else regain(id).then(resolve, reject)
        }
        timer = setTimeout(() => end('timer'), ms)
        sleeping.set(id, end)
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
      sleeping.get(id)?.('abandon')
      cancelResume(id, abandonedHistoryJob)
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
      for (const end of [...sleeping.values()]) end('close')
      const all = [...resumes.values()]
      resumes.clear()
      for (const entry of all) entry.grant()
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
