import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, dirname, relative, sep } from 'node:path'

/**
 * Phases of `createSessionManager`, in report order. Reattach is split per
 * session: `keeper-connect` is the descriptor read and socket connect,
 * `keeper-identify` is every identify, and `keeper-acquire` is the lease.
 * `keeper-catch-up` is the wait until a live Keeper's pump is ready after
 * that. Totals sum every sample. `maxMs` is the slowest session's sum, or
 * the largest span that has no session when that span is slower.
 *
 * Every session attaches at once on one thread, so a session's phase includes
 * waiting for the others' work. Phase totals can't be compared with `wallMs`.
 * `beforeAttachMs`, `attachMs` and `afterAttachMs` can: they don't overlap
 * and add up to it.
 */
export const startupPhaseNames = [
  'folder-lease',
  'store-enumeration',
  'store-open',
  'keeper-connect',
  'keeper-identify',
  'keeper-acquire',
  'keeper-catch-up',
  'index-metadata',
  'incarnation-scan',
  'deferred-repair'
] as const

export type StartupPhase = (typeof startupPhaseNames)[number]

type PhaseTotals = {
  total: number
  sessionlessMax: number
  sessions: Map<string, number>
}

export type StartupPhases = {
  readonly closed: boolean
  add(phase: StartupPhase, ms: number, sessionId?: string): void
  /** Marks where attaching the sessions starts; the result marks its end. */
  beginAttach(): () => void
  /** Records a catch-up already in progress, even after startup opens. */
  addCatchUp(catchUp: CatchUpTotals, completed?: boolean): void
  /** Calls `sink` with each catch-up that completes, for the background counts. */
  watchCatchUps(sink: (catchUp: CatchUpTotals) => void): void
  /** Stops recording startup phases while allowing existing catch-ups to finish. */
  seal(): void
  format(wallMs: number): string
  /** Drops every sample. Later calls, including from inherited tasks, do nothing. */
  close(): void
}

type CatchUpTotals = {
  sessionId: string
  ms: number
  /** Keeper rows folded, saved before or not, and the bytes they carry. */
  rows: number
  bytes: number
  foldMs: number
  /** Saving what was folded and publishing it. */
  commitMs: number
  /** Turns of the event loop that did any of it, and the longest hold of one. */
  slices: number
  longestSliceMs: number
}

const storage = new AsyncLocalStorage<StartupPhases>()
const sessionToken = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u

const summarize = (current: PhaseTotals | undefined) => {
  if (current === undefined) return { total: 0, max: 0, slowest: undefined }
  let slowest: string | undefined
  let sessionMax = 0
  for (const [id, ms] of current.sessions) {
    if (slowest === undefined || ms > sessionMax) {
      slowest = id
      sessionMax = ms
    }
  }
  if (slowest !== undefined && sessionMax >= current.sessionlessMax)
    return { total: current.total, max: sessionMax, slowest }
  return {
    total: current.total,
    max: current.sessionlessMax,
    slowest: undefined
  }
}

export const createStartupPhases = (): StartupPhases => {
  let open = true
  let collectingCatchUps = true
  let phases = new Map<StartupPhase, PhaseTotals>()
  const began = performance.now()
  let attachStarted: number | undefined
  let attachEnded: number | undefined
  let slowestCatchUp: CatchUpTotals | undefined
  let catchUpSink: ((catchUp: CatchUpTotals) => void) | undefined
  const catchUpBuckets = [
    { key: 'lt10ms', upper: 10, count: 0 },
    { key: 'lt100ms', upper: 100, count: 0 },
    { key: 'lt1s', upper: 1_000, count: 0 },
    { key: 'lt3s', upper: 3_000, count: 0 },
    { key: 'lt10s', upper: 10_000, count: 0 },
    { key: 'gte10s', upper: Infinity, count: 0 }
  ]
  let catchUpMax = 0
  let incompleteCatchUps = 0
  const bucket = (phase: StartupPhase): PhaseTotals => {
    const existing = phases.get(phase)
    if (existing !== undefined) return existing
    const created: PhaseTotals = {
      total: 0,
      sessionlessMax: 0,
      sessions: new Map()
    }
    phases.set(phase, created)
    return created
  }
  return {
    get closed() {
      return !open
    },
    add(phase, ms, sessionId) {
      if (!open) return
      const current = bucket(phase)
      current.total += ms
      const id =
        sessionId !== undefined && sessionToken.test(sessionId)
          ? sessionId
          : undefined
      if (id === undefined) {
        if (ms > current.sessionlessMax) current.sessionlessMax = ms
        return
      }
      const sum = (current.sessions.get(id) ?? 0) + ms
      current.sessions.set(id, sum)
    },
    beginAttach() {
      attachStarted = performance.now()
      return () => {
        attachEnded = performance.now()
      }
    },
    watchCatchUps(sink) {
      catchUpSink = sink
    },
    addCatchUp(catchUp, completed = true) {
      if (!collectingCatchUps) return
      if (completed)
        try {
          catchUpSink?.(catchUp)
        } catch {
          // A count observer cannot change startup.
        }
      const { sessionId, ms } = catchUp
      const totals = bucket('keeper-catch-up')
      totals.total += ms
      if (sessionToken.test(sessionId))
        totals.sessions.set(
          sessionId,
          (totals.sessions.get(sessionId) ?? 0) + ms
        )
      else totals.sessionlessMax = Math.max(totals.sessionlessMax, ms)
      if (slowestCatchUp === undefined || ms > slowestCatchUp.ms)
        slowestCatchUp = catchUp
      if (!completed) {
        incompleteCatchUps++
        return
      }
      const band = catchUpBuckets.find(band => ms < band.upper)
      if (band !== undefined) band.count++
      catchUpMax = Math.max(catchUpMax, ms)
    },
    seal() {
      open = false
    },
    format(wallMs) {
      const within = (at: number | undefined) =>
        at === undefined ? wallMs : Math.min(wallMs, at - began)
      const attachAt = within(attachStarted)
      const attachedAt = within(attachEnded)
      const parts = [
        `Startup phases wallMs=${wallMs.toFixed(1)}`,
        `beforeAttachMs=${attachAt.toFixed(1)}`,
        `attachMs=${(attachedAt - attachAt).toFixed(1)}`,
        `afterAttachMs=${(wallMs - attachedAt).toFixed(1)}`
      ]
      for (const name of startupPhaseNames) {
        const { total, max, slowest } = summarize(phases.get(name))
        parts.push(
          `${name} totalMs=${total.toFixed(1)} maxMs=${max.toFixed(1)}` +
            (slowest === undefined ? '' : ` slowest=${slowest}`)
        )
      }
      parts.push(
        'catch-up-histogram',
        ...catchUpBuckets.map(({ key, count }) => `${key}=${count}`),
        `maxMs=${catchUpMax.toFixed(1)}`,
        `incomplete=${incompleteCatchUps}`
      )
      if (slowestCatchUp !== undefined) {
        const { sessionId, ms, rows, bytes, foldMs, commitMs } = slowestCatchUp
        const { slices, longestSliceMs } = slowestCatchUp
        parts.push(
          `slowest-catch-up session=${sessionId} ms=${ms.toFixed(1)} rows=${rows} bytes=${bytes} ` +
            `foldMs=${foldMs.toFixed(1)} commitMs=${commitMs.toFixed(1)} ` +
            `slices=${slices} longestSliceMs=${longestSliceMs.toFixed(1)}`
        )
      }
      return parts.join(' ')
    },
    close() {
      if (!collectingCatchUps) return
      open = false
      collectingCatchUps = false
      for (const band of catchUpBuckets) band.count = 0
      catchUpMax = 0
      incompleteCatchUps = 0
      for (const totals of phases.values()) totals.sessions.clear()
      phases.clear()
      phases = new Map()
      slowestCatchUp = undefined
    }
  }
}

const currentStartup = (): StartupPhases | undefined => {
  const phases = storage.getStore()
  if (phases === undefined || phases.closed) return undefined
  return phases
}

/** The collector inherited by this task, when startup recording was turned on. */
export const inheritedStartup = ():
  | { readonly closed: boolean }
  | undefined => {
  const phases = storage.getStore()
  if (phases === undefined) return undefined
  return { closed: phases.closed }
}

/**
 * Runs `run` inside `phases` and returns its result. The callback must return
 * the original promise, not an awaited wrapper, so the caller's context is
 * restored before that promise settles. A missing collector just runs `run`.
 */
export const withStartupPhases = <T>(
  phases: StartupPhases | undefined,
  run: () => T
): T => (phases === undefined ? run() : storage.run(phases, run))

/** Records a span measured by the caller. No-op outside startup. */
export const recordStartup = (
  phase: StartupPhase,
  sessionId: string | undefined,
  ms: number
): void => {
  currentStartup()?.add(phase, ms, sessionId)
}

/** Times one existing step. No-op outside startup, and it adds no I/O. */
export const timeStartup = <T>(
  phase: StartupPhase,
  sessionId: string | undefined,
  run: () => T
): T => {
  const phases = currentStartup()
  if (phases === undefined) return run()
  const started = performance.now()
  try {
    return run()
  } finally {
    if (!phases.closed)
      phases.add(phase, performance.now() - started, sessionId)
  }
}

/**
 * Starts a span for an await that stays at the call site. Returns undefined
 * when startup is not being recorded, so the await is not wrapped.
 */
export const beginStartup = (
  phase: StartupPhase,
  sessionId?: string
): (() => void) | undefined => {
  const phases = currentStartup()
  if (phases === undefined) return undefined
  const started = performance.now()
  return () => {
    if (phases.closed) return
    phases.add(phase, performance.now() - started, sessionId)
  }
}

/** Marks the attach of every session. No-op outside startup. */
export const beginStartupAttach = (): (() => void) | undefined =>
  currentStartup()?.beginAttach()

/**
 * What a reported run-ready measures of its catch-up. Made per run, only when
 * the run is reported, and held by that run alone: nothing outlives the run.
 */
export type CatchUpScope = { span?: CatchUpSpan }

type CatchUpSpan = {
  startedAt: number
  endedAt: number
  ms: number
  rows: number
  bytes: number
  foldMs: number
  commitMs: number
  /** Only measured during startup, where turns of the event loop are counted. */
  slices?: number
  longestSliceMs?: number
}

const catchUpScopes = new AsyncLocalStorage<CatchUpScope>()

/** Runs `work` with `scope` inherited by its catch-up; no scope just runs it. */
export const withCatchUpScope = <T>(
  scope: CatchUpScope | undefined,
  work: () => T
): T => (scope === undefined ? work() : catchUpScopes.run(scope, work))

/**
 * Measures one session's catch-up with its Keeper. Returns undefined outside
 * startup and outside a reported run, so nothing is timed there.
 */
export const beginStartupCatchUp = (sessionId: string) => {
  const phases = currentStartup()
  const scope = catchUpScopes.getStore()
  if (phases === undefined && scope === undefined) return undefined
  const started = performance.now()
  const totals = { rows: 0, bytes: 0, foldMs: 0, commitMs: 0 }
  /**
   * Runs from the first work in one turn of the event loop to the last. Only
   * startup counts turns: outside it no timer is scheduled.
   */
  let slice: { from: number; to: number } | undefined
  let slices = 0
  let longestSliceMs = 0
  const endSlice = () => {
    if (slice === undefined) return
    slices++
    longestSliceMs = Math.max(longestSliceMs, slice.to - slice.from)
    slice = undefined
  }
  const timed = (part: 'foldMs' | 'commitMs') => () => {
    const from = performance.now()
    if (phases !== undefined && slice === undefined) {
      slice = { from, to: from }
      setImmediate(endSlice)
    }
    return () => {
      const to = performance.now()
      totals[part] += to - from
      if (slice !== undefined) slice.to = to
    }
  }
  return {
    row(bytes: number) {
      totals.rows++
      totals.bytes += bytes
    },
    fold: timed('foldMs'),
    commit: timed('commitMs'),
    end(completed = true) {
      const now = performance.now()
      const ms = now - started
      // Making the session ready follows its last commit in the same turn.
      if (slice !== undefined) slice.to = now
      endSlice()
      if (scope !== undefined)
        scope.span = {
          ...totals,
          startedAt: started,
          endedAt: now,
          ms,
          ...(phases === undefined ? {} : { slices, longestSliceMs })
        }
      if (phases === undefined) return
      phases.addCatchUp(
        { sessionId, ms, ...totals, slices, longestSliceMs },
        completed
      )
    }
  }
}

/**
 * Describes the catch-up that ran inside a reported run which began at
 * `began` and ended at `ended`, with the time before and after it. Slices are
 * named only when they were counted.
 */
export const describeCatchUp = (
  scope: CatchUpScope,
  began: number,
  ended: number
): string => {
  const span = scope.span
  if (span === undefined) return ' catchUp=none'
  const f = (ms: number) => ms.toFixed(1)
  const slices =
    span.slices === undefined
      ? ''
      : ` catchUpSlices=${span.slices} longestCatchUpSliceMs=${f(span.longestSliceMs ?? 0)}`
  return (
    ` beforeCatchUpMs=${f(span.startedAt - began)} catchUpMs=${f(span.ms)}` +
    ` foldMs=${f(span.foldMs)} commitMs=${f(span.commitMs)}` +
    ` otherCatchUpMs=${f(span.ms - span.foldMs - span.commitMs)}` +
    ` afterCatchUpMs=${f(ended - span.endedAt)}` +
    ` catchUpRows=${span.rows} catchUpBytes=${span.bytes}` +
    slices
  )
}

/** The session that owns `path`, when `path` is inside the sessions root. */
export const startupSessionId = (
  sessionsRoot: string,
  path: string
): string | undefined => {
  const rel = relative(sessionsRoot, path)
  if (rel === '' || rel.startsWith('..')) return undefined
  const id = rel.split(sep)[0]
  return id === undefined || id.length === 0 ? undefined : id
}

/** The session that owns a root store directory or an incarnation directory. */
export const startupSessionDirectoryId = (
  directory: string
): string | undefined => {
  const parent = basename(dirname(directory))
  if (parent === 'incarnations') return basename(dirname(dirname(directory)))
  if (parent === 'sessions') return basename(directory)
  return undefined
}
