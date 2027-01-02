/**
 * Counts the host's background work, in a window, so its CPU can be told
 * apart from the rest of the host. Counters only: no reads, no timers per
 * slice. A summary is reported once per window, and only when something ran
 * in it. A job that takes at least `slowMs` is reported on its own too.
 */
export const backgroundKinds = [
  'index',
  'typed-coverage',
  'derived-copy',
  'startup-fold'
] as const
export type BackgroundKind = (typeof backgroundKinds)[number]

/**
 * Whether a kind has a CPU count. index and typed-coverage count the host
 * thread's CPU between their yields; derived-copy counts only the synchronous
 * start of its copy, since the rest runs off the thread; startup-fold has none.
 */
const countsCpu: Record<BackgroundKind, boolean> = {
  index: true,
  'typed-coverage': true,
  'derived-copy': true,
  'startup-fold': false
}

type Totals = {
  finished: number
  wallMs: number
  cpuMs: number
  rows: number
  bytes: number
  yielded: number
  paused: number
  /** CPU per session, for the window's heaviest one. */
  cpuBySession: Map<string, number>
}

const empty = (): Totals => ({
  finished: 0,
  wallMs: 0,
  cpuMs: 0,
  rows: 0,
  bytes: 0,
  yielded: 0,
  paused: 0,
  cpuBySession: new Map()
})

export type BackgroundJob = {
  /** Adds the host thread's CPU since the last resume, before a yield or an await. */
  pause(): void
  /** Marks where the host thread's CPU is counted from again, after a yield. */
  resume(): void
  rows(count: number): void
  bytes(count: number): void
  yielded(): void
  paused(): void
  /** Ends the job: counts its wall time and, if it was slow, reports it. */
  finish(): void
}

export type BackgroundWork = ReturnType<typeof createBackgroundWork>

/** The host thread's CPU, in ms. */
const threadCpuMs = (): number => {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}

const format = (kind: BackgroundKind, totals: Totals): string => {
  const cpu = countsCpu[kind] ? totals.cpuMs.toFixed(1) : 'not-counted'
  let top = ''
  if (countsCpu[kind]) {
    // The heaviest session in the window; a store's CPU shows even when no job is slow.
    let heaviest: [string, number] | undefined
    for (const entry of totals.cpuBySession)
      if (heaviest === undefined || entry[1] > heaviest[1]) heaviest = entry
    top =
      heaviest === undefined
        ? ' topSession=none'
        : ` topSession=${heaviest[0]} topSessionCpuMs=${heaviest[1].toFixed(1)}`
  }
  return `${kind}(finished=${totals.finished} wallMs=${totals.wallMs.toFixed(1)} cpuMs=${cpu} rows=${totals.rows} bytes=${totals.bytes} yielded=${totals.yielded} paused=${totals.paused}${top})`
}

export const createBackgroundWork = ({
  report,
  windowMs = 60_000,
  slowMs = 500,
  now = () => performance.now(),
  cpu = threadCpuMs
}: {
  report: (message: string) => void
  windowMs?: number
  slowMs?: number
  now?: () => number
  cpu?: () => number
}) => {
  let timer: ReturnType<typeof setInterval> | undefined
  // Once closed, nothing is counted or reported again, even by a job that finishes late.
  let closed = false
  const totals = Object.fromEntries(
    backgroundKinds.map(kind => [kind, empty()])
  ) as Record<BackgroundKind, Totals>
  let queued: () => number = () => 0
  const say = (message: string) => {
    try {
      report(message)
    } catch {
      // A report observer cannot change the work it measures.
    }
  }
  const slow = (
    kind: BackgroundKind,
    sessionId: string | undefined,
    wallMs: number,
    cpuMs: number,
    rows: number,
    bytes: number,
    yielded: number,
    paused: number
  ) => {
    const cpuText = countsCpu[kind] ? cpuMs.toFixed(1) : 'not-counted'
    say(
      `Slow background job kind=${kind}${sessionId === undefined ? '' : ` session=${sessionId}`} wallMs=${wallMs.toFixed(1)} cpuMs=${cpuText} rows=${rows} bytes=${bytes} yielded=${yielded} paused=${paused}`
    )
  }
  const add = (
    kind: BackgroundKind,
    sessionId: string | undefined,
    part: Partial<Totals> & { wallMs: number; cpuMs?: number }
  ) => {
    if (closed) return
    const total = totals[kind]
    total.finished++
    total.wallMs += part.wallMs
    total.cpuMs += part.cpuMs ?? 0
    total.rows += part.rows ?? 0
    total.bytes += part.bytes ?? 0
    total.yielded += part.yielded ?? 0
    total.paused += part.paused ?? 0
    if (sessionId !== undefined && part.cpuMs !== undefined)
      total.cpuBySession.set(
        sessionId,
        (total.cpuBySession.get(sessionId) ?? 0) + part.cpuMs
      )
    if (part.wallMs >= slowMs)
      slow(
        kind,
        sessionId,
        part.wallMs,
        part.cpuMs ?? 0,
        part.rows ?? 0,
        part.bytes ?? 0,
        part.yielded ?? 0,
        part.paused ?? 0
      )
  }

  /** Takes the window's counts out, so nothing counted later is in this window. */
  const takeWindow = (): Record<BackgroundKind, Totals> => {
    const taken = { ...totals }
    for (const kind of backgroundKinds) totals[kind] = empty()
    return taken
  }
  /** Reports a taken window, if anything ran in it. */
  const emit = (window: Record<BackgroundKind, Totals>): void => {
    const active = backgroundKinds.filter(
      kind =>
        window[kind].finished > 0 ||
        window[kind].yielded > 0 ||
        window[kind].paused > 0
    )
    if (active.length === 0) return
    let waiting = 0
    try {
      waiting = queued()
    } catch {
      // A queue count that fails is left out of the summary.
    }
    const parts = active.map(kind => format(kind, window[kind])).join(' ')
    say(
      `Background work window=${Math.round(windowMs / 1000)}s queued=${waiting} ${parts}`
    )
  }
  const work = {
    /** The queue length to report at the end of a window. */
    setQueued(count: () => number): void {
      queued = count
    },
    begin(kind: BackgroundKind, sessionId?: string): BackgroundJob {
      const began = now()
      // The CPU since `mark` is this job's, and only while it is active: a pause
      // or a finish ends the count, so work outside the job is never in it.
      let mark: number | undefined = cpu()
      let cpuMs = 0
      const settle = () => {
        if (mark !== undefined) cpuMs += cpu() - mark
        mark = undefined
      }
      let rows = 0
      let bytes = 0
      let yielded = 0
      let paused = 0
      let done = false
      return {
        pause: settle,
        resume() {
          settle()
          mark = cpu()
        },
        rows(count) {
          rows += count
        },
        bytes(count) {
          bytes += count
        },
        yielded() {
          yielded++
        },
        paused() {
          paused++
        },
        finish() {
          if (done) return
          done = true
          settle()
          add(kind, sessionId, {
            wallMs: now() - began,
            cpuMs,
            rows,
            bytes,
            yielded,
            paused
          })
        }
      }
    },
    /** For a job that is measured as a whole, without CPU (a startup fold). */
    record(
      kind: BackgroundKind,
      part: { wallMs: number; rows?: number; bytes?: number },
      sessionId?: string
    ): void {
      add(kind, sessionId, { ...part, yielded: 0, paused: 0 })
    },
    /** The summary of the window, or nothing when nothing ran in it. Starts a new window. */
    flush(): void {
      if (closed) return
      emit(takeWindow())
    },
    /**
     * Starts the window timer, once the manager has opened: a failed open
     * never starts one. The timer never keeps the process alive.
     */
    start(): void {
      if (closed || timer !== undefined) return
      timer = setInterval(() => work.flush(), windowMs)
      timer.unref()
    },
    /**
     * Reports the last partial window, then stops the timer. Terminal: later
     * finishes, records and flushes change nothing and report nothing.
     */
    close(): void {
      if (closed) return
      // Closed and stopped before the final window is reported, so a reporter
      // that calls close or flush again gets nothing.
      closed = true
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      emit(takeWindow())
    }
  }
  return work
}
