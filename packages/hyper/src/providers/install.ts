import { tryit } from 'radash'
import { createId } from '../events/id.js'
import { HyperFailure } from '../failure.js'
import {
  type HostOperatingSystem,
  type InstallPlatform,
  processEnvironmentCopy,
  type RunShell,
  runShell,
  type ShellHandle
} from '../platform/index.js'
import { claimInstall, type InstallLock } from '../platform/install-lock.js'
import {
  type ImmediateInstall,
  type InstallEvent,
  type InstallMethod,
  type InstallResult,
  installOffer,
  type ProviderSetup,
  type ResolvedProviderSetup
} from './setup.js'

type Report = (line: string) => void

// The served process's stderr is its local log. Ids and causes only:
// never installer output.
const reportToStderr: Report = line => {
  process.stderr.write(`${line}\n`)
}

type Stuck = Map<string, { runId: string; lock: InstallLock }>

// A stuck run blocks every later install for this provider until its
// process group is gone, so it is always reported when it starts.
const markStuck = (
  stuck: Stuck,
  live: Live,
  lock: InstallLock,
  cause: 'stop-failed' | 'release-refused',
  report: Report
): void => {
  stuck.set(live.providerId, { runId: live.runId, lock })
  tryit(report)(
    `${live.providerId} install ${live.runId} blocked: cause=${cause}`
  )
}

export type InstallRun = {
  runId: string
  command: { platform: InstallPlatform; method: InstallMethod }
  events: () => AsyncIterable<InstallEvent>
  result: Promise<InstallResult>
  cancel: () => Promise<void>
}

/** Whether an install started. `run.result` resolves when it ends. */
export type InstallStart =
  | { outcome: 'started'; run: InstallRun }
  | ImmediateInstall

export type BeginInstallInput = {
  providerId: string
  setup: ProviderSetup
  state: () => Promise<'missing' | 'current' | 'outdated'>
  explicitExecutable: boolean
  clearLookup?: () => void
  signal?: AbortSignal
}

/** An installer implemented by Hyper, with no vendor lifecycle scripts. */
export type RunInProcess = (input: {
  signal: AbortSignal
  progress: (line: string) => void
}) => Promise<void>

type Subscriber = {
  queue: InstallEvent[]
  wake: (() => void) | null
  detached: boolean
}

type Live = {
  providerId: string
  runId: string
  startedAt: number
  platform: InstallPlatform
  method: InstallMethod
  lines: string[]
  carry: { stdout: string; stderr: string }
  subscribers: Set<Subscriber>
  ended: boolean
  stopRequested: boolean
  recheck: AbortController
  lock: InstallLock | null
  result: Promise<InstallResult>
  resolve: (result: InstallResult) => void
  cancel: () => Promise<void>
}

export type InstallRegistry = {
  begin: (
    input: Omit<BeginInstallInput, 'setup' | 'providerId'>
  ) => Promise<InstallStart>
  isRunning: () => boolean
  cancel: (input: { runId: string }) => Promise<void>
  stopAll: (options?: { settlePending?: boolean }) => Promise<void>
  setup: (explicitExecutable?: boolean) => ResolvedProviderSetup
}

const deepFreeze = (value: object): void => {
  Object.freeze(value)
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null && !Object.isFrozen(child))
      deepFreeze(child)
  }
}

/** Capture the shipped recipe before any consumer sees a setup view. */
export const installRecipe = (
  setup: ProviderSetup
): ((providerId: string) => InstallRegistry) => {
  const recipe = structuredClone(setup)
  deepFreeze(recipe)
  return providerId => createInstallRegistry(recipe, providerId)
}

export const createInstallRegistry = (
  recipe: ProviderSetup,
  providerId: string,
  options: {
    runShell?: RunShell
    runInProcess?: RunInProcess
    afterShell?: RunInProcess
    /** Decide the install offer as if the host were this OS. */
    platform?: HostOperatingSystem
    lockDirectory?: string | null
    report?: Report
  } = {}
): InstallRegistry => {
  const frozenRecipe = structuredClone(recipe)
  deepFreeze(frozenRecipe)
  const lives = new Map<string, Live>()
  const state = { closed: false }
  const pending: { current: Promise<InstallStart> | null } = { current: null }
  const stuck: Stuck = new Map()
  return {
    begin: input => {
      if (pending.current !== null)
        return pending.current.then(start =>
          start.outcome === 'started'
            ? joinInstall(
                lives.get(providerId) ?? failMissingLive(),
                input.signal
              )
            : start
        )
      const started = beginInstall(
        { ...input, setup: frozenRecipe, providerId },
        lives,
        state,
        options,
        stuck
      )
      pending.current = started
      void started.then(
        () => {
          if (pending.current === started) pending.current = null
        },
        () => {
          if (pending.current === started) pending.current = null
        }
      )
      return started
    },
    isRunning: () => lives.has(providerId) || pending.current !== null,
    cancel: async ({ runId }) => {
      const live = lives.get(providerId)
      if (live?.runId === runId) await live.cancel()
    },
    stopAll: async ({ settlePending = false } = {}) => {
      state.closed = true
      await Promise.all([...lives.values()].map(live => live.cancel()))
      if (settlePending) await pending.current?.catch(() => undefined)
    },
    setup: (explicitExecutable = false) => ({
      ...structuredClone(frozenRecipe),
      offer: installOffer(frozenRecipe, {
        explicitExecutable,
        ...(options.platform === undefined
          ? {}
          : { platform: options.platform })
      })
    })
  }
}

const acceptText = (
  live: Live,
  stream: 'stdout' | 'stderr',
  text: string
): void => {
  const parts = `${live.carry[stream]}${text}`.split('\n')
  live.carry[stream] = parts.pop() ?? ''
  for (const line of parts) emitLine(live, stream, line, true)
}

const emitLine = (
  live: Live,
  stream: 'stdout' | 'stderr',
  line: string,
  newline: boolean
): void => {
  live.lines.push(line)
  emit(live, {
    type: 'output',
    stream,
    text: `${line}${newline ? '\n' : ''}`
  })
}

const flushCarry = (live: Live): void => {
  for (const stream of ['stdout', 'stderr'] as const) {
    if (live.carry[stream] === '') continue
    emitLine(live, stream, live.carry[stream], false)
    live.carry[stream] = ''
  }
}

const emit = (live: Live, event: InstallEvent): void => {
  for (const sub of live.subscribers) {
    sub.queue.push(event)
    const wake = sub.wake
    sub.wake = null
    wake?.()
  }
}

const finish = (
  live: Live,
  result: InstallResult,
  lives: Map<string, Live>
): void => {
  if (live.ended) return
  flushCarry(live)
  live.ended = true
  live.resolve(result)
  for (const sub of live.subscribers) {
    const wake = sub.wake
    sub.wake = null
    wake?.()
  }
  if (lives.get(live.providerId) === live) lives.delete(live.providerId)
}

const subscribe = (live: Live): AsyncIterable<InstallEvent> => {
  const sub: Subscriber = {
    queue: [
      {
        type: 'snapshot',
        startedAt: live.startedAt,
        output: [...live.lines]
      }
    ],
    wake: null,
    detached: false
  }
  live.subscribers.add(sub)
  const pull = (): Promise<IteratorResult<InstallEvent>> => {
    const value = sub.queue.shift()
    if (value !== undefined) {
      return Promise.resolve({ value, done: false })
    }
    if (sub.detached) return Promise.resolve({ value: undefined, done: true })
    if (live.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise(resolve => {
      sub.wake = () => {
        resolve(pull())
      }
      if (sub.detached || (live.ended && sub.queue.length === 0)) {
        sub.wake = null
        resolve({ value: undefined, done: true })
      }
    })
  }
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => pull(),
        return: () => {
          sub.detached = true
          live.subscribers.delete(sub)
          const wake = sub.wake
          sub.wake = null
          wake?.()
          return Promise.resolve({ value: undefined, done: true })
        }
      }
    }
  }
}

const view = (live: Live): InstallRun => ({
  runId: live.runId,
  command: { platform: live.platform, method: structuredClone(live.method) },
  events: () => subscribe(live),
  result: live.result,
  cancel: () => live.cancel()
})

const failMissingLive = (): Live => {
  throw new HyperFailure('other', 'The installer run is missing.')
}

const failureMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'The status check failed.'

// How the run ended, from its shell's exit and the status read after it.
// Never throws: a failure is a result.
const runResult = async (
  live: Live,
  handle: ShellHandle,
  input: BeginInstallInput,
  stuck: Stuck,
  report: Report,
  afterShell?: RunInProcess
): Promise<InstallResult> => {
  try {
    const outcome = await handle.exit
    if (outcome.kind === 'stop-failed') {
      if (live.lock !== null)
        markStuck(stuck, live, live.lock, 'stop-failed', report)
      return {
        outcome: 'failed',
        reason: 'stop-failed',
        message: outcome.message
      }
    }
    if (live.stopRequested || outcome.kind === 'cancelled') {
      return { outcome: 'cancelled' }
    }
    if (outcome.kind === 'timeout') {
      flushCarry(live)
      return {
        outcome: 'failed',
        reason: 'timeout',
        tail: [...live.lines]
      }
    }
    if (outcome.kind === 'spawn') {
      if (handle.pid === undefined) live.lock?.markNeverSpawned()
      return {
        outcome: 'failed',
        reason: 'spawn',
        tail: [outcome.message]
      }
    }
    const code = outcome.code ?? 1
    if (code !== 0) {
      flushCarry(live)
      const signal =
        outcome.code === null && outcome.signal !== null
          ? [`signal ${outcome.signal}`]
          : []
      return {
        outcome: 'failed',
        reason: 'exit',
        exitCode: code,
        tail: [...live.lines, ...signal]
      }
    }
    if (live.method.kind !== 'in-process' && afterShell !== undefined) {
      try {
        await afterShell({
          signal: live.recheck.signal,
          progress: line => acceptText(live, 'stdout', `${line}\n`)
        })
      } catch (error) {
        if (live.stopRequested || live.recheck.signal.aborted) {
          return { outcome: 'cancelled' }
        }
        if (error instanceof Error && error.message.length > 0) {
          acceptText(live, 'stderr', `${error.message}\n`)
        }
        flushCarry(live)
        return {
          outcome: 'failed',
          reason: 'exit',
          exitCode: 1,
          tail: [...live.lines]
        }
      }
      if (live.stopRequested) return { outcome: 'cancelled' }
    }
    emit(live, { type: 'checking' })
    input.clearLookup?.()
    const after = await Promise.race([
      input.state(),
      new Promise<never>((_, reject) => {
        if (live.recheck.signal.aborted) {
          reject(new HyperFailure('cancelled', 'The command was cancelled.'))
          return
        }
        live.recheck.signal.addEventListener(
          'abort',
          () =>
            reject(new HyperFailure('cancelled', 'The command was cancelled.')),
          { once: true }
        )
      })
    ])
    if (live.stopRequested) return { outcome: 'cancelled' }
    if (after !== 'current') {
      flushCarry(live)
      return {
        outcome: 'failed',
        reason: 'not-found-after',
        exitCode: 0,
        tail: [...live.lines]
      }
    }
    return { outcome: 'installed' }
  } catch (error) {
    if (live.stopRequested) return { outcome: 'cancelled' }
    return {
      outcome: 'failed',
      reason: 'status-check',
      message: failureMessage(error)
    }
  }
}

// A run's result is its end: the machine lock is released (or the run is
// marked stuck) before the result resolves, so a caller that begins the next
// install the instant this one ends is never refused by this run's lock.
// The result resolves even when the release throws.
const settle = async (
  live: Live,
  handle: ShellHandle,
  input: BeginInstallInput,
  lives: Map<string, Live>,
  stuck: Stuck,
  report: Report,
  afterShell?: RunInProcess
): Promise<void> => {
  const result = await runResult(live, handle, input, stuck, report, afterShell)
  try {
    if (live.lock !== null && !stuck.has(live.providerId)) {
      if (!(await live.lock.release()))
        markStuck(stuck, live, live.lock, 'release-refused', report)
    }
  } finally {
    finish(live, result, lives)
  }
}

/**
 * One install for one provider. Nothing runs for an immediate outcome.
 * A second caller joins the live run and gets its own subscription.
 * Output is streamed to subscribers and retained for the result.
 */
const beginInstall = async (
  input: BeginInstallInput,
  lives: Map<string, Live>,
  state: { closed: boolean },
  options: {
    runShell?: RunShell
    runInProcess?: RunInProcess
    afterShell?: RunInProcess
    platform?: HostOperatingSystem
    lockDirectory?: string | null
    report?: Report
  },
  stuck: Stuck
): Promise<InstallStart> => {
  if (state.closed || input.signal?.aborted)
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  const existing = lives.get(input.providerId)
  if (existing !== undefined) {
    return joinInstall(existing, input.signal)
  }
  const blocked = stuck.get(input.providerId)
  if (blocked !== undefined) {
    if ((await blocked.lock.groupGone()) && (await blocked.lock.release()))
      stuck.delete(input.providerId)
    else
      return {
        outcome: 'not-offered',
        reason: `Installer run ${blocked.runId} is still running.`
      }
  }
  const status = await input.state()
  if (state.closed || input.signal?.aborted)
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  if (status === 'current') {
    return { outcome: 'not-needed' }
  }
  const offer = installOffer(input.setup, {
    explicitExecutable: input.explicitExecutable,
    ...(options.platform === undefined ? {} : { platform: options.platform })
  })
  if (!offer.offered) return { outcome: 'not-offered', reason: offer.reason }
  const joined = lives.get(input.providerId)
  if (joined !== undefined) return joinInstall(joined, input.signal)
  if (state.closed || input.signal?.aborted === true) {
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const runId = createId()
  const claimed =
    options.lockDirectory === null
      ? null
      : await claimInstall(input.providerId, runId, options.lockDirectory)
  if (state.closed || input.signal?.aborted) {
    if (claimed !== null && 'lock' in claimed) await claimed.lock.release()
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  if (claimed !== null && 'busy' in claimed)
    return {
      outcome: 'not-offered',
      reason: `Installer run ${claimed.busy} is still running.`
    }
  const lock = claimed?.lock ?? null
  if (state.closed || input.signal?.aborted) {
    await lock?.release()
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const confirmed = await input.state().catch(async error => {
    await lock?.release()
    throw error
  })
  if (state.closed || input.signal?.aborted) {
    await lock?.release()
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  if (confirmed === 'current') {
    await lock?.release()
    return { outcome: 'not-needed' }
  }
  const method = offer.method
  const env = { ...installEnvironment(), ...method.env }
  if (hasCredentialedProxy(env)) {
    await lock?.release()
    return {
      outcome: 'not-offered',
      reason:
        'A proxy with a password is set in the environment. Install it yourself.'
    }
  }
  await lock?.markSpawning().catch(async error => {
    await lock.abandon()
    throw error
  })
  if (state.closed || input.signal?.aborted) {
    await lock?.abandon()
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const shell = options.runShell ?? runShell
  const handle = await (async (): Promise<ShellHandle> => {
    try {
      if (method.kind === 'in-process') {
        if (options.runInProcess === undefined)
          throw new HyperFailure('other', 'The installer is unavailable.')
        return inProcessHandle(options.runInProcess)
      }
      return shell({
        command: method.command,
        env,
        deferStart: true,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      })
    } catch (error) {
      await lock?.abandon()
      throw error
    }
  })()
  try {
    await lock?.setGroup(handle.pid)
    if (state.closed || input.signal?.aborted) {
      throw new HyperFailure('cancelled', 'The command was cancelled.')
    }
    handle.start?.()
  } catch (error) {
    handle.cancel()
    await handle.exit
    if (handle.pid === undefined) lock?.markNeverSpawned()
    await lock?.release()
    throw error
  }
  const box: { resolve: (result: InstallResult) => void } = {
    resolve: () => undefined
  }
  const result = new Promise<InstallResult>(resolve => {
    box.resolve = resolve
  })
  const live: Live = {
    providerId: input.providerId,
    runId,
    startedAt: Date.now(),
    platform: offer.platform,
    method,
    lines: [],
    carry: { stdout: '', stderr: '' },
    subscribers: new Set(),
    ended: false,
    stopRequested: false,
    recheck: new AbortController(),
    lock,
    result,
    resolve: value => {
      box.resolve(value)
    },
    cancel: async () => {
      if (live.ended) return
      live.stopRequested = true
      live.recheck.abort()
      handle.cancel()
      await result
    }
  }
  handle.onOutput(output => {
    acceptText(live, output.stream, output.text)
  })
  lives.set(input.providerId, live)
  if (input.signal !== undefined) {
    const onAbort = (): void => {
      void live.cancel()
    }
    if (input.signal.aborted) void live.cancel()
    else {
      input.signal.addEventListener('abort', onAbort, { once: true })
      void live.result.finally(() =>
        input.signal?.removeEventListener('abort', onAbort)
      )
    }
  }
  const report = options.report ?? reportToStderr
  if (method.kind === 'in-process') {
    void handle.exit.finally(() => lock?.markNeverSpawned())
  }
  void settle(
    live,
    handle,
    input,
    lives,
    stuck,
    report,
    options.afterShell
  ).catch(error => {
    tryit(report)(
      `${input.providerId} install ${runId} settle failed: ${failureMessage(error)}`
    )
  })
  return { outcome: 'started', run: view(live) }
}

const inProcessHandle = (run: RunInProcess): ShellHandle => {
  const controller = new AbortController()
  const state: {
    started: boolean
    listener: ((output: { stream: 'stdout'; text: string }) => void) | null
    // The failure line of a run that throws before a listener is attached.
    unheard: string | null
    resolve: (exit: Awaited<ShellHandle['exit']>) => void
  } = {
    started: false,
    listener: null,
    unheard: null,
    resolve: () => undefined
  }
  const exit = new Promise<Awaited<ShellHandle['exit']>>(done => {
    state.resolve = done
  })
  const finishExit = (code: 0 | 1): void => {
    state.resolve(
      controller.signal.aborted
        ? { kind: 'cancelled' }
        : { kind: 'exit', code, signal: null }
    )
  }
  // A run that fails on its own says why as its last output line, so the
  // failure's tail carries it. A cancelled run's error is the
  // abort itself, and its tail stays as it was. Writing the line never keeps
  // the exit from settling.
  const failWith = (error: unknown): void => {
    if (!controller.signal.aborted) {
      const text = `${failureMessage(error)}\n`
      if (state.listener === null) state.unheard = text
      else tryit(state.listener)({ stream: 'stdout', text })
    }
    finishExit(1)
  }
  return {
    exit,
    onOutput: next => {
      state.listener = next
      if (state.unheard !== null)
        tryit(next)({ stream: 'stdout', text: state.unheard })
      state.unheard = null
    },
    cancel: () => {
      controller.abort()
      if (!state.started) finishExit(1)
    },
    start: () => {
      state.started = true
      try {
        void run({
          signal: controller.signal,
          progress: line =>
            state.listener?.({ stream: 'stdout', text: `${line}\n` })
        }).then(
          () => finishExit(0),
          error => failWith(error)
        )
      } catch (error) {
        failWith(error)
      }
    }
  }
}

const joinInstall = async (
  live: Live,
  signal?: AbortSignal
): Promise<InstallStart> => {
  if (signal?.aborted === true) await live.cancel()
  else if (signal !== undefined) {
    const onAbort = (): void => {
      void live.cancel()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void live.result.finally(() => signal.removeEventListener('abort', onAbort))
  }
  return { outcome: 'started', run: view(live) }
}

/** Only process essentials and networking settings reach a vendor installer. */
export const installEnvironment = (): Record<string, string> => {
  const allowed = new Set([
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'LANG',
    'TERM',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'ALL_PROXY',
    'all_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'CURL_CA_BUNDLE',
    'REQUESTS_CA_BUNDLE',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'PROGRAMW6432',
    'TEMP',
    'TMP',
    'USERNAME',
    'USERDOMAIN',
    'PSMODULEPATH',
    'HOMEDRIVE',
    'HOMEPATH',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'OS'
  ])
  return Object.fromEntries(
    Object.entries(processEnvironmentCopy()).filter(
      ([name]) => allowed.has(name) || name.startsWith('LC_')
    )
  )
}

const proxyNames = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
]

const hasProxyUserinfo = (value: string): boolean => {
  try {
    const parsed = new URL(value)
    return parsed.username !== '' || parsed.password !== ''
  } catch {
    const authority = value
      .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
      .replace(/^\/\//, '')
      .split(/[/?#]/, 1)[0]
    return authority?.includes('@') ?? false
  }
}

const hasCredentialedProxy = (env: Readonly<Record<string, string>>): boolean =>
  proxyNames.some(name => {
    const value = env[name]
    return value !== undefined && hasProxyUserinfo(value)
  })
