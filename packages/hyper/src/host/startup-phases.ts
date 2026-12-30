import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, dirname, relative, sep } from 'node:path'

/**
 * Phases of `createSessionManager`, in report order. Reattach is split per
 * session: `keeper-connect` is the descriptor read and socket connect,
 * `keeper-identify` is every identify, and `keeper-acquire` is the lease.
 * `keeper-catch-up` is the wait until a live Keeper's pump is ready after
 * that. Totals sum every sample. `maxMs` is the slowest session's sum, or
 * the largest span that has no session when that span is slower.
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
  format(wallMs: number): string
  /** Drops every sample. Later calls, including from inherited tasks, do nothing. */
  close(): void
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
  let phases = new Map<StartupPhase, PhaseTotals>()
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
    format(wallMs) {
      const parts = [`Startup phases wallMs=${wallMs.toFixed(1)}`]
      for (const name of startupPhaseNames) {
        const { total, max, slowest } = summarize(
          open ? phases.get(name) : undefined
        )
        parts.push(
          `${name} totalMs=${total.toFixed(1)} maxMs=${max.toFixed(1)}` +
            (slowest === undefined ? '' : ` slowest=${slowest}`)
        )
      }
      return parts.join(' ')
    },
    close() {
      if (!open) return
      open = false
      for (const totals of phases.values()) totals.sessions.clear()
      phases.clear()
      phases = new Map()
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
 * Records later awaits in this task on `phases`. It does not wrap the await.
 * A closed collector still ignores them.
 */
export const enterStartupPhases = (phases: StartupPhases): void => {
  storage.enterWith(phases)
}

/** Runs `run` with startup samples recorded on `phases`. */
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
