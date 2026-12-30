import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { tryit } from 'radash'
import { z } from 'zod'
import type { CommandList } from '../../events/commands.js'
import type { JsonValue } from '../../events/json.js'
import { HyperFailure, unreachable } from '../../failure.js'
import type { CommandOutput, RunningProcess } from '../../platform/index.js'
import {
  findExecutable,
  PrivateFolder,
  ProcessSurvived,
  requireDirectory,
  runCommand,
  startAttached,
  stopProcess
} from '../../platform/index.js'
import type { Catalogue } from '../catalogue.js'
import type { Provider as HarnessProvider } from '../contract.js'
import { createExecutableVersionCache } from '../executable-version-cache.js'
import type {
  AccountEvidence,
  Provider,
  ProviderAccount,
  ProviderOptions,
  SignIn,
  SignInOutcome
} from '../index.js'
import { signInResult } from '../index.js'
import { installRecipe } from '../install.js'
import { type ReportLine, silent } from '../report.js'
import { resolveLaunchLane } from '../setup.js'
import type { ModelsAuth } from './account.js'
import {
  billingAuthRequired,
  billingMethodMissing,
  modelsAuth,
  readLimits,
  readPlan
} from './account.js'
import { GrokCatalog } from './catalog.js'
import { grokCommandList, grokCommandsMethod } from './commands.js'
import { grokProcessEnvironment } from './environment.js'
import { GrokFailure } from './failure.js'
import { grokHistory, readGrokScratchHistory } from './history.js'
import { probeGrok } from './probe.js'
import { grokProviderId } from './provider-id.js'
import { grokLaunch, grokSetup, grokStartableLaneIds } from './setup.js'
import { readVersionToken } from './version.js'

const signInPollIntervalMs = 2_000
const ansiPattern = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`,
  'g'
)
const deviceUrlPrefix = 'https://accounts.x.ai/oauth2/device'
const confirmCodePrompt = 'Confirm this code in your browser:'
// 2.0.25 prints this, then an https link, and no user code. The process
// opens the system browser itself; it does not go through `open` or BROWSER.
const openUrlPrompt = 'Open this URL in a browser to sign in:'
const userCodePattern = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/

type SignInRun = {
  cancelled: boolean
  wake: (() => void) | null
  cancel: () => void
  release: () => void
  stop: Promise<HyperFailure | null> | null
}

type DeviceSignIn = {
  url: string
  code?: string
}

type SignInScan = {
  url: string | null
  code: string | null
  awaitingCode: boolean
  awaitingUrl: boolean
  urlAlone: boolean
}

type Runtime = {
  chain: Promise<void>
  closed: boolean
  probe: RunningProcess | null
  login: RunningProcess | null
  signing: SignInRun | null
  // Every process this provider started and still holds, each with its
  // exit, so a stop never signals a pid Node has already reaped.
  held: Set<RunningProcess>
}

type Settled = Exclude<ModelsAuth, { kind: 'unknown' }>

type VersionRead = { version: string | null }

type ProbeRead =
  | { kind: 'reported'; billing: JsonValue; initialize: JsonValue }
  | { kind: 'auth-required'; initialize: JsonValue }
  | { kind: 'method-missing'; initialize: JsonValue }

const grokFailure = GrokFailure.thrown

const asGrokFailure = (error: unknown): HyperFailure =>
  grokFailure(
    'other',
    error instanceof Error ? error.message : 'Grok could not be checked.',
    error
  )

const outputText = (output: CommandOutput): string =>
  `${output.stdout}\n${output.stderr}`

const diagnosticOutput = (output: CommandOutput): string => {
  const text = outputText(output)
  return text.trim().length === 0 ? '' : `\n${text}`
}

const textOfChunk = (chunk: Buffer | string): string =>
  typeof chunk === 'string' ? chunk : chunk.toString('utf8')

const deviceSignInUrl = (line: string): DeviceSignIn | null => {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line
  for (const token of text.split(/\s+/)) {
    if (!token.startsWith(deviceUrlPrefix)) continue
    const [parseError, parsed] = tryit(() => new URL(token))()
    if (
      parseError !== undefined ||
      parsed === undefined ||
      parsed.pathname !== '/oauth2/device'
    ) {
      continue
    }
    const code = parsed.searchParams.get('user_code')
    if (code === null || !userCodePattern.test(code)) continue
    // The device code is already part of the URL. Capture it here instead
    // of waiting for the CLI's optional, human-oriented echo on a later
    // line; some versions keep running after printing only this URL.
    return { url: token, code }
  }
  return null
}

const browserSignInUrl = (line: string): string | null => {
  const text = (line.endsWith('\r') ? line.slice(0, -1) : line).trim()
  if (!text.startsWith('https://') || /\s/.test(text)) return null
  const [parseError, parsed] = tryit(() => new URL(text))()
  if (
    parseError !== undefined ||
    parsed === undefined ||
    parsed.protocol !== 'https:'
  ) {
    return null
  }
  return text
}

const acceptSignInLine = (found: SignInScan, line: string): void => {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line
  if (found.url === null) {
    const signIn = deviceSignInUrl(text)
    if (signIn !== null) {
      found.url = signIn.url
      if (signIn.code !== undefined) found.code = signIn.code
    }
  }
  const trimmed = text.trim()
  if (trimmed.length === 0) return
  if (found.awaitingUrl) {
    if (found.url !== null) return
    const url = browserSignInUrl(text)
    if (url === null) return
    found.url = url
    found.urlAlone = true
    found.awaitingUrl = false
    return
  }
  if (found.awaitingCode) {
    found.awaitingCode = false
    if (userCodePattern.test(trimmed)) found.code = trimmed
    return
  }
  if (trimmed === confirmCodePrompt) found.awaitingCode = true
  if (trimmed === openUrlPrompt) found.awaitingUrl = true
}

const deviceSignInFrom = (found: SignInScan): DeviceSignIn | null => {
  const url = found.url
  if (url === null) return null
  return found.code === null ? { url } : { url, code: found.code }
}

const sleep = (
  ms: number,
  holder: { wake: (() => void) | null }
): Promise<void> =>
  new Promise(resolve => {
    const timer = setTimeout(() => {
      holder.wake = null
      resolve()
    }, ms)
    holder.wake = () => {
      clearTimeout(timer)
      holder.wake = null
      resolve()
    }
  })

const newInstallRegistry = installRecipe(grokSetup)

const grokDisplayName = 'Grok CLI'

const createGrok = (input: {
  clientName: string
  explicitPath?: string
  home?: string
  report: ReportLine
}): Pick<
  Provider,
  | 'id'
  | 'displayName'
  | 'company'
  | 'setup'
  | 'install'
  | 'cancelInstall'
  | 'account'
  | 'models'
  | 'stopEverything'
> &
  Pick<
    Required<HarnessProvider>,
    'deleteScratch' | 'usageHistory' | 'commands'
  > => {
  const installs = newInstallRegistry(grokProviderId, input.report)
  const { explicitPath, home, report } = input
  const starts = new Set<Promise<RunningProcess>>()
  const checks = new AbortController()
  const updateChecks = new Set<Promise<unknown>>()
  // A context-window mismatch is written once per model and figures, not
  // on every catalogue read.
  const reportedWindowMismatches = new Set<string>()
  const state: Runtime = {
    chain: Promise.resolve(),
    closed: false,
    probe: null,
    login: null,
    signing: null,
    held: new Set()
  }

  const stoppedFailure = (): HyperFailure =>
    grokFailure('cancelled', 'Grok was stopped.')

  const ensureOpen = (): void => {
    if (state.closed) throw stoppedFailure()
  }

  // Login streams its address, so it is not a runCommand. Spawn can resolve
  // after stop has already sampled pids.
  const beginStart = (
    pending: Promise<RunningProcess>
  ): Promise<RunningProcess> => {
    const tracked = pending.then(async running => {
      if (!state.closed) {
        state.held.add(running)
        return running
      }
      // Any other failure has already been forced by `stopProcess` itself.
      // A process still running after SIGKILL goes up to the caller: its
      // bare pid is never signalled here.
      const [stopError] = await tryit(() =>
        stopProcess({ pid: running.pid, start: null, exited: running.exited })
      )()
      if (stopError instanceof ProcessSurvived) throw stopError
      throw stoppedFailure()
    })
    starts.add(tracked)
    void tracked
      .finally(() => {
        starts.delete(tracked)
      })
      .catch(() => undefined)
    return tracked
  }

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = state.chain.then(work, work)
    state.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      throw asGrokFailure(error)
    }
  }

  const environment = (): Record<string, string> =>
    grokProcessEnvironment(home === undefined ? {} : { GROK_HOME: home })

  const findBinary = (): string => {
    try {
      return findExecutable({
        name: 'grok',
        homeFolders: ['.grok/bin'],
        ...(explicitPath === undefined ? {} : { explicitPath })
      })
    } catch (error) {
      if (
        explicitPath !== undefined ||
        !(error instanceof HyperFailure) ||
        error.kind !== 'not-installed'
      ) {
        throw error
      }
    }
    return findExecutable({
      name: 'grok',
      explicitPath: join(homedir(), '.grok', 'bin', 'grok')
    })
  }

  const locate = (): string | AccountEvidence<never> => {
    try {
      return findBinary()
    } catch (error) {
      if (error instanceof HyperFailure && error.kind === 'not-installed')
        return { kind: 'missing' }
      throw error
    }
  }

  const runGrok = async (
    bin: string,
    args: readonly string[],
    signal: AbortSignal
  ): Promise<CommandOutput> => {
    ensureOpen()
    const [error, output] = await tryit(() =>
      runCommand({
        argv: [bin, ...args],
        env: environment(),
        signal: AbortSignal.any([checks.signal, signal])
      })
    )()
    if (error === undefined) {
      if (state.closed) throw stoppedFailure()
      return output
    }
    if (
      state.closed &&
      error instanceof HyperFailure &&
      error.kind === 'cancelled'
    ) {
      throw stoppedFailure()
    }
    throw error
  }

  const runUpdateCheck = (signal: AbortSignal) =>
    guard(async () => {
      const output = await runGrok(
        findBinary(),
        ['update', '--check', '--json'],
        signal
      )
      if (output.status !== 0)
        throw grokFailure(
          'provider-unavailable',
          `Grok update check failed.${diagnosticOutput(output)}`,
          output
        )
      const [error, raw] = tryit(() => JSON.parse(output.stdout) as unknown)()
      const parsed = z
        .object({
          currentVersion: z.string().min(1),
          latestVersion: z.string().min(1),
          updateAvailable: z.boolean(),
          error: z.string().nullish()
        })
        .safeParse(raw)
      if (error !== undefined || !parsed.success || parsed.data.error != null)
        throw grokFailure(
          'provider-unavailable',
          parsed.success && parsed.data.error != null
            ? parsed.data.error
            : `Grok update check returned incomplete data.${diagnosticOutput(output)}`,
          error ?? output
        )
      return {
        kind: 'reported' as const,
        current: parsed.data.currentVersion,
        latest: parsed.data.latestVersion,
        available: parsed.data.updateAvailable
      }
    })

  const checkForUpdate = (signal: AbortSignal) => {
    const check = runUpdateCheck(signal)
    updateChecks.add(check)
    void check.finally(() => updateChecks.delete(check)).catch(() => undefined)
    return check
  }

  const readVersion = async (
    bin: string,
    signal: AbortSignal
  ): Promise<VersionRead> => {
    const output = await runGrok(bin, ['--version'], signal)
    if (output.status !== 0) {
      throw grokFailure(
        'provider-unavailable',
        `Grok could not report its version.${diagnosticOutput(output)}`,
        output
      )
    }
    const token =
      readVersionToken(output.stdout) ?? readVersionToken(output.stderr)
    return { version: token }
  }

  const readOnce = async (
    bin: string,
    signal: AbortSignal
  ): Promise<ModelsAuth> => {
    const output = await runGrok(bin, ['models'], signal)
    if (output.status !== 0) {
      throw grokFailure(
        'provider-unavailable',
        `Grok could not report whether it is signed in.${diagnosticOutput(output)}`,
        output
      )
    }
    return modelsAuth(output.stdout)
  }

  const readSettled = async (
    bin: string,
    signal: AbortSignal
  ): Promise<Settled> => {
    const first = await readOnce(bin, signal)
    if (first.kind === 'unknown') {
      throw grokFailure(
        'provider-unavailable',
        'Grok could not report whether it is signed in.'
      )
    }
    if (first.kind === 'in') return first
    const second = await readOnce(bin, signal)
    if (second.kind === 'unknown') {
      throw grokFailure(
        'provider-unavailable',
        'Grok could not report whether it is signed in.'
      )
    }
    return second
  }

  const trackProbe = (running: RunningProcess | null): void => {
    if (running === null) {
      const current = state.probe
      if (current !== null) state.held.delete(current)
      state.probe = null
      return
    }
    state.probe = running
    state.held.add(running)
  }

  // Grok answers `_x.ai/commands/list` for a folder before any session is
  // opened, so nothing is left in its session list. The rows that need a
  // session are not in this answer.
  const listCommands = async ({
    folder,
    signal
  }: {
    folder: string
    signal: AbortSignal
  }): Promise<CommandList> => {
    ensureOpen()
    const reply = await probeGrok({
      executable: findBinary(),
      env: environment(),
      signal: AbortSignal.any([checks.signal, signal]),
      onProcess: trackProbe,
      ask: { method: grokCommandsMethod, params: { cwd: folder } }
    })
    const answer =
      reply.initialize.kind === 'error' ? reply.initialize : reply.billing
    const list =
      answer?.kind === 'result' ? grokCommandList(answer.result) : null
    if (list === null)
      throw grokFailure(
        'provider-unavailable',
        'Grok did not report its commands.',
        answer?.kind === 'error' ? answer.error : answer
      )
    return list
  }

  const readProbe = async (
    bin: string,
    signal: AbortSignal
  ): Promise<ProbeRead> => {
    ensureOpen()
    const reply = await probeGrok({
      executable: bin,
      env: environment(),
      signal: AbortSignal.any([checks.signal, signal]),
      onProcess: trackProbe
    })
    ensureOpen()
    const initialize = reply.initialize
    if (initialize.kind !== 'result') {
      throw grokFailure(
        'provider-unavailable',
        'Grok did not report its models.',
        initialize.error
      )
    }
    const billing = reply.billing
    if (billing === null) {
      throw grokFailure('provider-unavailable', 'Grok did not report its plan.')
    }
    switch (billing.kind) {
      case 'error':
        if (billingAuthRequired(billing.error)) {
          return {
            kind: 'auth-required',
            initialize: initialize.result
          }
        }
        // A missing method is unknown, not a failed read. A dropped reply
        // still throws above.
        if (billingMethodMissing(billing.error)) {
          return {
            kind: 'method-missing',
            initialize: initialize.result
          }
        }
        throw grokFailure(
          'provider-unavailable',
          'Grok did not report its plan.',
          billing.error
        )
      case 'result':
        return {
          kind: 'reported',
          initialize: initialize.result,
          billing: billing.result
        }
      default:
        return unreachable(billing)
    }
  }

  const readReady = async (
    bin: string,
    version: string | undefined,
    signal: AbortSignal
  ): Promise<AccountEvidence<never>> => {
    const ready = (
      read: Exclude<ProbeRead, { kind: 'auth-required' }>
    ): AccountEvidence<never> => ({
      kind: 'installed',
      version,
      signIn: {
        kind: 'signed-in',
        method: null,
        account: {
          plan: read.kind === 'reported' ? readPlan(read.billing) : null,
          email: null
        }
      }
    })
    const first = await readProbe(bin, signal)
    if (first.kind !== 'auth-required') return ready(first)
    const again = await readSettled(bin, signal)
    if (again.kind === 'out')
      return { kind: 'installed', version, signIn: { kind: 'signed-out' } }
    const second = await readProbe(bin, signal)
    if (second.kind === 'auth-required')
      throw grokFailure(
        'provider-unavailable',
        'Grok says you are signed in, but it would not report your account. Try signing in to Grok again.'
      )
    return ready(second)
  }
  const inspect = async (
    signal: AbortSignal
  ): Promise<AccountEvidence<never>> => {
    ensureOpen()
    const located = locate()
    if (typeof located !== 'string') return located
    const [, version] = await tryit(() => readVersion(located, signal))()
    signal.throwIfAborted()
    const settled = await readSettled(located, signal)
    const result: AccountEvidence<never> =
      settled.kind === 'out'
        ? {
            kind: 'installed',
            version: version?.version ?? undefined,
            signIn: { kind: 'signed-out' }
          }
        : await readReady(located, version?.version ?? undefined, signal)
    ensureOpen()
    return result
  }

  const requireBinary = (): Promise<string> =>
    exclusive(async () => {
      const located = findBinary()
      return located
    })

  const readDeviceSignIn = (
    running: RunningProcess,
    sign: SignInRun
  ): Promise<DeviceSignIn> =>
    new Promise((resolve, reject) => {
      const gate = { done: false }
      const carry = { text: '' }
      const found: SignInScan = {
        url: null,
        code: null,
        awaitingCode: false,
        awaitingUrl: false,
        urlAlone: false
      }
      const finish = (value: DeviceSignIn | HyperFailure): void => {
        if (gate.done) return
        gate.done = true
        if (value instanceof HyperFailure) {
          reject(value)
          return
        }
        resolve(value)
      }
      const complete = (ready: DeviceSignIn | null): ready is DeviceSignIn =>
        ready !== null && (ready.code !== undefined || found.urlAlone)
      const finishIfComplete = (): void => {
        const ready = deviceSignInFrom(found)
        if (!complete(ready)) return
        finish(ready)
      }
      const acceptRemainder = (): void => {
        const line = carry.text
        if (line.length === 0) return
        carry.text = ''
        acceptSignInLine(found, line)
      }
      const consume = (text: string): void => {
        const parts = text.split('\n')
        carry.text = parts.at(-1) ?? ''
        for (const line of parts.slice(0, -1)) {
          if (gate.done) return
          acceptSignInLine(found, line)
          finishIfComplete()
        }
        // A code line may be the last write and not end in a newline.
        if (gate.done || !found.awaitingCode) return
        const partial = carry.text
        if (partial.length === 0) return
        const trimmed = (
          partial.endsWith('\r') ? partial.slice(0, -1) : partial
        ).trim()
        if (!userCodePattern.test(trimmed)) return
        carry.text = ''
        acceptSignInLine(found, partial)
        finishIfComplete()
      }
      const scan = (chunk: Buffer | string): void => {
        if (gate.done) return
        try {
          const piece = textOfChunk(chunk)
          ansiPattern.lastIndex = 0
          consume(`${carry.text}${piece}`.replace(ansiPattern, ''))
        } catch (cause) {
          finish(
            grokFailure(
              'provider-unavailable',
              cause instanceof RangeError
                ? `Grok sign-in response exceeded runtime capacity: ${cause.message}`
                : 'Grok sign-in sent a response that could not be read.',
              cause
            )
          )
        }
      }

      running.stdout.on('data', scan)
      running.stderr.on('data', scan)
      void running.exited.then(() => {
        acceptRemainder()
        if (sign.cancelled) {
          finish(grokFailure('cancelled', 'The sign-in was cancelled.'))
          return
        }
        const ready = deviceSignInFrom(found)
        // Checked before `complete`: its false branch narrows to null, which
        // a found address without its code is not.
        if (ready === null) {
          finish(
            grokFailure(
              'provider-unavailable',
              'Grok did not return a sign-in address.'
            )
          )
          return
        }
        if (complete(ready)) finish(ready)
        else
          finish(
            grokFailure(
              'provider-unavailable',
              'Grok did not return a sign-in code.'
            )
          )
      })
    })

  const waitForSignedIn = (
    sign: SignInRun,
    running: RunningProcess,
    cancelled: Promise<void>,
    signal: AbortSignal
  ): Promise<SignInOutcome> => {
    const pollSignIn = async (): Promise<SignInOutcome> => {
      if (sign.cancelled) return 'cancelled'
      const current = await inspect(signal)
      if (current.kind === 'installed' && current.signIn.kind === 'signed-in')
        return 'signed-in'
      const woke = await Promise.race([
        sleep(signInPollIntervalMs, sign).then(() => 'slept' as const),
        running.exited.then(() => 'exited' as const),
        cancelled.then(() => 'cancelled' as const)
      ])
      if (sign.cancelled || woke === 'cancelled') return 'cancelled'
      if (woke === 'exited') {
        const confirmed = await inspect(signal)
        if (
          confirmed.kind === 'installed' &&
          confirmed.signIn.kind === 'signed-in'
        )
          return 'signed-in'
        throw grokFailure(
          'provider-unavailable',
          'Grok did not finish signing in.'
        )
      }
      return pollSignIn()
    }
    return pollSignIn()
  }

  const startSignIn = (
    options: Parameters<
      NonNullable<ProviderAccount<string>['signIn']>['start']
    >[0]
  ): Promise<SignIn> => {
    const lane = resolveLaunchLane(grokSetup, grokStartableLaneIds, options)
    const launch = grokLaunch[lane]
    const loginFlag = launch.flag
    if (state.closed) return Promise.reject(stoppedFailure())
    if (state.signing !== null) {
      return Promise.reject(
        grokFailure('already-running', 'A sign-in is already in progress.')
      )
    }
    const sign: SignInRun = {
      cancelled: false,
      wake: null,
      cancel: () => undefined,
      release: () => undefined,
      stop: null
    }
    const cancelled = new Promise<void>(resolve => {
      sign.release = resolve
    })
    const stopLogin = (
      running: RunningProcess
    ): Promise<HyperFailure | null> => {
      const pending = sign.stop
      if (pending !== null) return pending
      const next = (async (): Promise<HyperFailure | null> => {
        const [error] = await tryit(() =>
          stopProcess({
            pid: running.pid,
            start: null,
            exited: running.exited
          })
        )()
        if (error === undefined) return null
        return asGrokFailure(error)
      })()
      sign.stop = next
      return next
    }
    sign.cancel = () => {
      sign.cancelled = true
      sign.release()
      sign.wake?.()
      const login = state.login
      if (login !== null) void stopLogin(login)
    }
    state.signing = sign
    const onAbort = () => sign.cancel()
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
    const published = { url: false }
    const promptBox: {
      resolve: (prompt: DeviceSignIn) => void
      reject: (error: HyperFailure) => void
    } = {
      resolve: () => undefined,
      reject: () => undefined
    }
    const promptReady = new Promise<DeviceSignIn>((resolve, reject) => {
      promptBox.resolve = resolve
      promptBox.reject = reject
    })
    const finished = (async (): Promise<SignInOutcome> => {
      const loginDir: { folder: PrivateFolder | null } = { folder: null }
      const end: {
        outcome: SignInOutcome | null
        failure: HyperFailure | null
      } = { outcome: null, failure: null }
      const runningBox: { current: RunningProcess | null } = { current: null }
      const stopped: { error: HyperFailure | null } = { error: null }
      try {
        if (sign.cancelled) {
          throw grokFailure('cancelled', 'The sign-in was cancelled.')
        }
        const bin = await requireBinary()
        if (sign.cancelled) {
          throw grokFailure('cancelled', 'The sign-in was cancelled.')
        }
        // Sign-in runs before sessions(), so there is no provider directory
        // yet. The socket stays in a private temp dir, never in grok's home.
        const directory = await PrivateFolder.create('hyper-grok-login-')
        loginDir.folder = directory
        const socketPath = join(directory.path, 'login.sock')
        await rm(socketPath, { force: true })
        if (state.closed || sign.cancelled) {
          throw sign.cancelled
            ? grokFailure('cancelled', 'The sign-in was cancelled.')
            : stoppedFailure()
        }
        // Launch can change credentials before the next await.
        const running = await beginStart(
          startAttached({
            argv: [bin, 'login', loginFlag, '--leader-socket', socketPath],
            env: {
              ...environment(),
              ...launch.env
            }
          })
        )
        runningBox.current = running
        // First reaction to process exit, before verification can yield to a
        state.login = running
        running.stdin.on('error', () => undefined)
        running.stdout.on('error', () => undefined)
        running.stderr.on('error', () => undefined)
        if (sign.cancelled) {
          throw grokFailure('cancelled', 'The sign-in was cancelled.')
        }
        // Device login prints a URL and a code.
        const prompt = await readDeviceSignIn(running, sign)
        published.url = true
        promptBox.resolve(prompt)
        const outcome = await waitForSignedIn(
          sign,
          running,
          cancelled,
          options.signal
        )
        end.outcome = outcome
        catalogueValue = null
        catalogueGeneration++
      } catch (error) {
        if (sign.cancelled) {
          end.outcome = 'cancelled'
          end.failure = grokFailure('cancelled', 'The sign-in was cancelled.')
        } else {
          end.failure = asGrokFailure(error)
        }
      } finally {
        if (state.signing === sign) state.signing = null
        // Also refresh after a cancellation or failed verification. A login
        // process may not report its exit before cleanup begins.
        state.login = null
        const running = runningBox.current
        stopped.error = running === null ? null : await stopLogin(running)
        if (running !== null) state.held.delete(running)
        // Never rejects, and its result is ignored: a folder that cannot be
        // removed does not replace the sign-in's outcome. Kept when the login
        // process could not be stopped: a surviving grok may still use its
        // login.sock, and a leftover private folder is safer than freeing its
        // name.
        if (stopped.error === null) void (await loginDir.folder?.remove())
      }
      if (stopped.error !== null && end.outcome !== null) {
        if (!published.url) promptBox.reject(stopped.error)
        throw stopped.error
      }
      if (end.outcome === null) {
        const failure =
          end.failure ??
          grokFailure('other', 'Grok could not start signing in.')
        const surfaced =
          stopped.error === null
            ? failure
            : grokFailure(stopped.error.kind, stopped.error.message, failure)
        if (!published.url) promptBox.reject(surfaced)
        throw surfaced
      }
      if (end.failure !== null && !published.url) promptBox.reject(end.failure)
      return end.outcome
    })()
    void finished.catch(() => undefined)
    void finished
      .finally(() => options.signal.removeEventListener('abort', onAbort))
      .catch(() => undefined)
    return promptReady.then(prompt => {
      if (prompt.code === undefined) {
        return {
          next: 'in-browser' as const,
          url: prompt.url,
          link: Promise.resolve(prompt.url),
          finished
        }
      }
      return signInResult({
        url: prompt.url,
        code: prompt.code,
        next: 'show-code',
        lane: options?.lane,
        finished
      })
    })
  }

  let catalogueValue: Catalogue | null = null
  let catalogueGeneration = 0
  let catalogueStored = 0
  const catalogue = ({
    signal,
    refresh
  }: {
    signal: AbortSignal
    refresh?: boolean
  }): Promise<Catalogue> => {
    if (state.closed) return Promise.reject(stoppedFailure())
    if (refresh === true) catalogueGeneration++
    const generation = catalogueGeneration
    const flight = exclusive(() =>
      guard(async () => {
        signal.throwIfAborted()
        ensureOpen()
        if (
          !refresh &&
          generation < catalogueStored &&
          catalogueStored === catalogueGeneration &&
          catalogueValue !== null
        )
          return catalogueValue
        const located = findBinary()
        const probeGeneration = ++catalogueGeneration
        // Calls already waiting can use this result; later calls probe again.
        const probed = await readProbe(located, signal)
        if (probed.kind === 'auth-required') {
          throw grokFailure('signed-out', 'Grok is not signed in.')
        }
        const value = GrokCatalog.catalogue({
          initialize: probed.initialize,
          plan: probed.kind === 'reported' ? readPlan(probed.billing) : null,
          fetchedAt: Date.now(),
          onSkip: detail =>
            report(`hyper grok: diagnostic: skipped a model row: ${detail}`),
          onWindowMismatch: (id, vendor, hyper) => {
            const key = `${id}:${vendor}:${hyper}`
            if (reportedWindowMismatches.has(key)) return
            reportedWindowMismatches.add(key)
            report(
              `hyper grok: diagnostic: context window mismatch for ${id}: vendor ${vendor}, Hyper reference ${hyper}`
            )
          }
        })
        if (probeGeneration === catalogueGeneration) {
          catalogueValue = value
          catalogueStored = probeGeneration
        }
        return value
      })
    )
    return flight
  }

  const stopEverything = async (): Promise<void> => {
    state.closed = true
    checks.abort()
    state.signing?.cancel()
    await Promise.allSettled([...updateChecks])
    await installs.stopAll()
    while (starts.size > 0) {
      await Promise.allSettled([...starts])
    }
    const held = [...state.held]
    const settled = await Promise.allSettled(
      held.map(running =>
        stopProcess({
          pid: running.pid,
          start: null,
          exited: running.exited
        })
      )
    )
    const failed = settled.find(result => result.status === 'rejected')
    if (failed !== undefined && failed.status === 'rejected') {
      throw asGrokFailure(failed.reason)
    }
  }

  const install: Provider['install'] = options =>
    installs.begin({
      state: async () => (typeof locate() === 'string' ? 'current' : 'missing'),
      explicitExecutable: explicitPath !== undefined,
      ...(options?.signal === undefined ? {} : { signal: options.signal })
    })

  const deleteSupport = createExecutableVersionCache<boolean>({
    keep: () => true
  })
  const deleteScratch: NonNullable<HarnessProvider['deleteScratch']> = async ({
    vendorSessionId,
    preserveUsage
  }) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(vendorSessionId))
      throw new Error('Grok did not identify the scratch conversation.')
    const path = findBinary()
    const supported = await deleteSupport.read(path, async () => {
      const help = await runGrok(
        path,
        ['sessions', 'delete', '--help'],
        checks.signal
      )
      return (
        help.status === 0 && help.stdout.includes('Usage: grok sessions delete')
      )
    })
    if (!supported) return 'skipped'
    await preserveUsage(
      await readGrokScratchHistory(
        home === undefined ? {} : { home },
        vendorSessionId,
        checks.signal
      )
    )
    const result = await runGrok(
      path,
      ['sessions', 'delete', vendorSessionId],
      checks.signal
    )
    if (result.status !== 0)
      throw new Error(
        result.stderr.trim() || 'Grok did not confirm scratch deletion.'
      )
    return 'deleted'
  }

  return {
    id: grokProviderId,
    displayName: grokDisplayName,
    company: 'xAI',
    get setup() {
      return installs.setup(explicitPath !== undefined)
    },
    install,
    cancelInstall: installs.cancel,
    account: {
      methods: {},
      read: signal => exclusive(() => guard(() => inspect(signal))),
      checkForUpdate,
      signIn: {
        start: startSignIn,
        cancel: () => {
          state.signing?.cancel()
          return Promise.resolve()
        }
      },
      limits: signal =>
        exclusive(() =>
          guard(async () => {
            const located = locate()
            if (typeof located !== 'string')
              return { kind: 'not-installed' as const }
            const read = await readProbe(located, signal)
            if (read.kind === 'auth-required')
              return { kind: 'signed-out' as const }
            if (read.kind === 'method-missing')
              return { kind: 'not-reported' as const }
            const limits = readLimits(read.billing, Date.now())
            if (
              limits === null ||
              (limits.plan === null && limits.windows.length === 0)
            )
              throw grokFailure(
                'provider-unavailable',
                'Grok sent plan limits Hyper cannot read.',
                read.billing
              )
            return { kind: 'read' as const, limits }
          })
        )
    },
    models: { catalogue },
    commands: { list: listCommands },
    deleteScratch,
    usageHistory: () => grokHistory(home === undefined ? {} : { home }),
    stopEverything
  }
}

export const grokInstallOffer = () => newInstallRegistry(grokProviderId).setup()

export const createGrokServices = (
  options: ProviderOptions,
  report: ReportLine = silent
) => {
  if (options.clientName.length === 0)
    throw grokFailure('invalid-request', 'The client name is not valid.')
  const home =
    options.home === undefined ? undefined : requireDirectory(options.home)
  return createGrok({
    report,
    clientName: options.clientName,
    ...(options.executable === undefined
      ? {}
      : { explicitPath: options.executable }),
    ...(home === undefined ? {} : { home })
  })
}
