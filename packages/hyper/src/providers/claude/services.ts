import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { finished, PassThrough, type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type {
  Query,
  SDKControlInitializeResponse,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions
} from '@anthropic-ai/claude-agent-sdk'
import { tryit } from 'radash'
import type { CommandList } from '../../events/commands.js'
import type { JsonValue } from '../../events/json.js'
import type { AccountLimits } from '../../events/schema.js'
import { HyperFailure } from '../../failure.js'
import { dataFolder } from '../../platform/data-folder.js'
import type {
  CommandOutput,
  ProcessExit,
  RunningProcess
} from '../../platform/index.js'
import {
  findExecutable,
  PrivateFolder,
  requireDirectory,
  runCommand,
  startAttached
} from '../../platform/index.js'
import type { Catalogue } from '../catalogue.js'
import type { Provider as HarnessProvider } from '../contract.js'
import type {
  AccountEvidence,
  Provider,
  ProviderAccount,
  ProviderOptions,
  ProviderSupport,
  SignIn,
  SignInOutcome
} from '../index.js'
import { signInResult } from '../index.js'
import { createInstallRegistry, installRecipe } from '../install.js'
import { supportsSignIn } from '../options.js'
import { type ReportLine, silent } from '../report.js'
import {
  collectUrl,
  stopQuiet,
  waitForExit,
  writeLine
} from '../sign-in-process.js'
import { type Method, methodOf, methods } from './account.js'

type ClaudeEvidence = AccountEvidence<Method>

import { harnessOptionsFor } from '../harness-options.js'
import {
  inputRequired,
  type ResolvedProviderSetup,
  resolveAfterLinkInputs,
  resolveLaunchLane,
  resolveSignInLane,
  type SetupInfo,
  type SignInLane
} from '../setup.js'
import type { AuthStatus } from './account.js'
import {
  accountStatus,
  initAccountSchema,
  isSubscriptionSignIn,
  parseAuthStatus,
  SignInUrl
} from './account.js'
import { ClaudeCatalogue } from './catalogue.js'
import { claudeCommandList } from './commands.js'
import { ClaudeEnvironment } from './environment.js'
import { ClaudeFailure } from './failure.js'
import { claudeHistory, readClaudeScratchHistory } from './history.js'
import { ClaudeLimits } from './limits.js'
import { claudeManagedMcpPath } from './managed-mcp.js'
import { ClaudeModelId } from './model-id.js'
import { claudeProviderId } from './provider-id.js'
import {
  installSdk,
  loadClaudeSdk,
  sdkInstalled,
  sdkVersion
} from './sdk-install.js'
import { claudeLaunch, claudeSetup, claudeStartableLaneIds } from './setup.js'
import { startClaude } from './spawn.js'
import { readVersionToken, supportedClaudeRange } from './version.js'

const installUrl = 'https://code.claude.com/docs/en/setup'
const probeShutdownWaitMs = 15_000
const promptEndTimeoutMs = 1_000

// A check folder whose background removal did not go as planned, written to
// the diagnostics: `shutdown-deadline` when Claude had
// not exited by the probe's deadline, `remove-failed` when the folder's
// removal failed. Never throws: it runs where no caller can catch.
// `shutdown-deadline` also names the probe's Claude: its pid, `none` when it
// never started, and how it exited, `running` when it has not.
type ProbeFolderProblem = 'shutdown-deadline' | 'remove-failed'
type ProbeChild = {
  pid: () => number | null
  exit: () => ProcessExit | null
}
const probeExitText = (exit: ProcessExit | null): string => {
  if (exit === null) return 'running'
  if (exit.status !== null) return String(exit.status)
  return exit.signal ?? 'unknown'
}
const reportProbeFolder = (
  report: ReportLine,
  problem: ProbeFolderProblem,
  folder: string,
  child?: ProbeChild
) => {
  tryit(() => {
    const detail =
      child === undefined
        ? ''
        : ` pid=${child.pid() ?? 'none'} exit=${probeExitText(child.exit())}`
    report(
      `hyper claude: check folder cleanup: ${problem} (folder=${folder}${detail})`
    )
  })()
}

// Removes a probe's or sign-in's folder. Its remove() never rejects: a
// removal that failed comes back in the result, and is reported here as
// `remove-failed`. Never rejects.
const removeFolder = async (
  report: ReportLine,
  folder: PrivateFolder
): Promise<void> => {
  const removal = await folder.remove()
  if (!removal.removed) reportProbeFolder(report, 'remove-failed', folder.path)
}

// `running` is the login process while it is held, with its exit, so a stop
// never signals a pid Node has already reaped.
type SignInRun = {
  lane: SignInLane
  cancel: () => void
  running: RunningProcess | null
  done: Promise<void>
}

type AccountProbe = {
  close: () => void
}

// Filled in when a probe's Claude has been told to close: `exited` settles
// once it has, and `stop` is what stops it. Null when Claude never started.
type ProbeClosing = ProbeChild & { exited: Promise<void>; stop: () => void }
type ProbeShutdown = {
  closing: ProbeClosing | null
}

// A probe's Claude, started through the SDK's spawn hook only so Hyper sees
// its real exit. `spawn` starts it exactly as the SDK asks, with the
// startClaude a session uses, but in Hyper's own process group as the SDK's
// spawn leaves it, and hands the SDK the process as Node's spawn would. `exited` settles once every Claude it
// started has exited or failed to start, and at once if none was started.
// Never rejects. `exit` is how the last Claude it started exited, null while
// it runs or when none was started. `pid` is the last Claude's pid once it
// has started, null before.
type ProbeProcess = ProbeChild & {
  spawn: (options: SpawnOptions) => SpawnedProcess
  exited: () => Promise<void>
}

// How long the hook's 'exit' waits for Claude's stderr to end, as the SDK's
// own spawn waits, so the failure's stderr tail is complete.
const stderrDrainMs = 200

type ProbeListener =
  | ((code: number | null, signal: NodeJS.Signals | null) => void)
  | ((error: Error) => void)

const probeProcess = (
  env: Record<string, string>,
  stderr: (chunk: Buffer | string) => void,
  report: ReportLine
): ProbeProcess => {
  const exits: Array<Promise<void>> = []
  const last: ProbeChild = { exit: () => null, pid: () => null }
  return {
    spawn: options => {
      const started = spawnProbe(options, env, stderr, report)
      exits.push(started.exited)
      last.exit = started.exit
      last.pid = started.pid
      return started.process
    },
    exited: async () => {
      await Promise.all(exits)
    },
    exit: () => last.exit(),
    pid: () => last.pid()
  }
}

// Settles once `stream` has ended or failed, or after `ms`, whichever is first.
const endedWithin = (stream: Readable, ms: number): Promise<void> =>
  new Promise(resolve => {
    const clock: { timer?: ReturnType<typeof setTimeout> } = {}
    const cleanup = finished(stream, () => {
      clearTimeout(clock.timer)
      cleanup()
      resolve()
    })
    clock.timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
  })

const spawnProbe = (
  options: SpawnOptions,
  env: Record<string, string>,
  stderr: (chunk: Buffer | string) => void,
  report: ReportLine
): ProbeChild & { process: SpawnedProcess; exited: Promise<void> } => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  // A write after the child exits is reported by the exit itself.
  stdin.on('error', () => undefined)
  stdout.on('error', () => undefined)
  const events = new EventEmitter()
  const state: {
    pid: number | null
    ended: boolean
    killed: boolean
    pendingSignal: NodeJS.Signals | null
    exitCode: number | null
    signalCode: NodeJS.Signals | null
  } = {
    pid: null,
    ended: false,
    killed: false,
    pendingSignal: null,
    exitCode: null,
    signalCode: null
  }
  const send = (pid: number, signal: NodeJS.Signals): boolean => {
    const [killError] = tryit(() => process.kill(pid, signal))()
    return killError === undefined
  }
  // As Node's kill: false once the child has exited or the signal failed.
  const kill = (signal: NodeJS.Signals): boolean => {
    if (state.ended) return false
    if (state.pid === null) {
      // Not started yet: sent the moment it is.
      state.pendingSignal = signal
      state.killed = true
      return true
    }
    if (!send(state.pid, signal)) return false
    state.killed = true
    return true
  }
  // The SDK aborts this only after stdin EOF and its grace; Node's spawn
  // then sends SIGTERM, and so does this.
  if (options.signal.aborted) kill('SIGTERM')
  else {
    options.signal.addEventListener('abort', () => kill('SIGTERM'), {
      once: true
    })
  }
  // Started now, as Node's spawn starts it: a synchronous throw from
  // startClaude reaches the SDK's spawn call. Only its promise is tried.
  // Claude started exactly when `started` is set: it never resolves to
  // undefined.
  const starting = startClaude(options, env, { detached: false })
  const exited = tryit(() => starting)()
    .then(async ([error, started]) => {
      if (started === undefined) {
        state.ended = true
        stdin.end()
        stdout.end()
        // An 'error' with no listener throws; the SDK always listens.
        if (events.listenerCount('error') > 0) {
          events.emit(
            'error',
            // A thrown non-Error can still arrive here.
            error instanceof Error ? error : new Error('Claude did not start.')
          )
        }
        return
      }
      // An EPIPE from a write racing the child's exit must not crash
      // Hyper. The exit is what reports the stop.
      started.stdin.on('error', () => undefined)
      started.stdout.on('error', () => undefined)
      started.stderr.on('error', () => undefined)
      state.pid = started.pid
      stdin.pipe(started.stdin)
      started.stdout.pipe(stdout)
      // The SDK reads stderr only from a process it spawned itself.
      started.stderr.on('data', stderr)
      if (state.pendingSignal !== null) {
        send(started.pid, state.pendingSignal)
      }
      const result = await started.exited
      state.exitCode = result.status
      state.signalCode = result.signal
      state.ended = true
      stdin.unpipe(started.stdin)
      stdin.end()
      // Claude has exited, so `exited` settles now; only the SDK's 'exit'
      // waits for the stderr that explains it.
      void endedWithin(started.stderr, stderrDrainMs).then(() => {
        events.emit('exit', result.status, result.signal)
      })
    })
    // Either branch can throw, as when the SDK's 'error' listener does.
    // `exited` still settles: the failure is reported, never rethrown.
    .catch(() => {
      tryit(report)('hyper claude: account probe: start handler failed')
    })
  const spawned: SpawnedProcess = {
    stdin,
    stdout,
    get killed() {
      return state.killed
    },
    get exitCode() {
      return state.exitCode
    },
    get signalCode() {
      return state.signalCode
    },
    kill,
    on: (event: 'exit' | 'error', listener: ProbeListener) => {
      events.on(event, listener)
    },
    once: (event: 'exit' | 'error', listener: ProbeListener) => {
      events.once(event, listener)
    },
    off: (event: 'exit' | 'error', listener: ProbeListener) => {
      events.off(event, listener)
    }
  }
  return {
    process: spawned,
    exited,
    exit: () =>
      state.ended && state.pid !== null
        ? { status: state.exitCode, signal: state.signalCode }
        : null,
    pid: () => state.pid
  }
}

// A new folder for one account probe or one sign-in, never shared or reused:
// Claude reads settings and instructions from its working folder, and a
// fixed path in the temp folder can be created first by another local user.
// The platform makes it private to this user under a random name. The caller
// removes it with the folder's remove once its use is over; remove never
// rejects, so a folder that cannot be removed does not change the outcome.
const accountWorkingFolder = async (): Promise<PrivateFolder> => {
  const [error, folder] = await tryit(() =>
    PrivateFolder.create('hyper-claude-check-')
  )()
  if (error !== undefined) {
    throw claudeFailure(
      'provider-unavailable',
      "Claude's check folder could not be created.",
      error
    )
  }
  return folder
}

type SignInAttempt = {
  cancelRequested: boolean
  releaseCancel: () => void
  urlSettled: boolean
  publishUrl: (url: string) => void
  failUrl: (error: HyperFailure) => void
  failure: HyperFailure | null
  running: RunningProcess | null
  // Folder removal started by the exit handler.
  exitReset: Promise<void> | null
  // The login's own working folder, once created. Removed after the process
  // exits, or in the attempt's cleanup when the process never started.
  folder: PrivateFolder | null
}

type Probe = {
  status: ClaudeEvidence
}

type VersionRead = { version: string | null }

type Observed = {
  chain: Promise<void>
  closed: boolean
  signing: SignInRun | null
  probe: AccountProbe | null
}

const claudeFailure = ClaudeFailure.thrown

const asClaudeFailure = (error: unknown): HyperFailure => {
  if (error instanceof HyperFailure) {
    if (error.provider !== undefined) return error
    return claudeFailure(error.kind, error.message, error)
  }
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'Claude could not be checked.'
  return claudeFailure('other', message, error)
}

// A probe read that failed because its Claude exited early: the SDK's own
// error, with Claude's exit and stderr as evidence, as the SDK's spawn
// once added. Any other error is returned as it is.
const probeExitFailure = (
  error: Error,
  exit: ProcessExit | null,
  stderr: string
): Error => {
  if (error instanceof HyperFailure || exit === null) return error
  if (exit.status === 0 && exit.signal === null) return error
  const message =
    // A non-Error rejection can still arrive here.
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'Claude could not be checked.'
  return claudeFailure(
    'provider-unavailable',
    stderr.length === 0 ? message : `${message}\n${stderr}`,
    { ...exit, stderr, error }
  )
}

const tail = (output: CommandOutput): string => {
  const text = [output.stdout, output.stderr].filter(Boolean).join('\n')
  return text.length === 0 ? '' : ` ${text}`
}

const drain = (stream: Readable): void => {
  stream.on('data', () => undefined)
  stream.on('error', () => undefined)
}

// The child's complete stderr for a failure cause.
const keepTail = (): {
  add: (chunk: Buffer | string) => void
  text: () => string
} => {
  const kept: Buffer[] = []
  return {
    add: chunk =>
      kept.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
    text: () => Buffer.concat(kept).toString()
  }
}

const exitEvidence = (status: number | null, stderr: string) => ({
  status,
  stderr
})

const newInstallRegistry = installRecipe(claudeSetup)

const claudeDisplayName = 'Claude Code'

const sdkOnlyMethod = {
  kind: 'in-process' as const,
  command: 'Install Claude Agent SDK',
  changes: [`Hyper provider data: claude/sdk/${sdkVersion}`],
  rerunsUpgrade: false,
  source: installUrl
}

const sdkOnlyRecipe: SetupInfo = {
  ...claudeSetup,
  install: {
    hosts: claudeSetup.install.hosts,
    executable: 'claude',
    supported: supportedClaudeRange,
    methods: {
      macos: sdkOnlyMethod,
      linux: sdkOnlyMethod,
      windows: sdkOnlyMethod
    }
  }
}

export const claudeSupport = {
  // Each path is one Hyper writes itself, so a consumer's value would be
  // replaced or would fight Hyper's. Everything else is passed as given.
  harnessOptions: {
    protectedKeys: [
      // Written at start (fold.ts `initial`).
      'cwd', // the session's folder
      'includePartialMessages', // Hyper's streaming of partial text
      'thinking', // Hyper's reasoning events
      'forwardSubagentText', // Hyper's helper text events
      'pathToClaudeCodeExecutable', // the installed Claude Hyper found
      'systemPrompt', // the preset plus the session's appended prompt
      'resume', // the conversation Hyper continues
      'disallowedTools', // written when the session turns a vendor tool off
      // The session's selection (catalogue.ts `startFields`).
      'model',
      'effort',
      'permissionMode',
      'allowDangerouslySkipPermissions',
      'settings.fastMode', // the speed setting
      'settings.permissions.ask', // the tools Hyper asks about
      // Written by the worker (sdk-worker.ts, worker-stdio.ts).
      'env', // the environment Hyper starts Claude with
      'hooks', // Hyper's tool attribution and compaction hooks
      'mcpServers', // the session's MCP servers and the host tools
      'canUseTool', // approvals go to the consumer
      'onElicitation', // questions go to the consumer
      'spawnClaudeCodeProcess', // the Keeper-held process
      // Not written by Hyper. It can't cross to the worker: it is not
      // serializable.
      'abortController',
      // The same options as command-line flags.
      'extraArgs.resume',
      'extraArgs.permission-mode',
      'extraArgs.dangerously-skip-permissions',
      'extraArgs.allow-dangerously-skip-permissions',
      'extraArgs.mcp-config',
      'extraArgs.settings',
      // Not written by Hyper. Hyper owns the conversation identity.
      'continue',
      'sessionId',
      'resumeSessionAt',
      'forkSession',
      'extraArgs.continue',
      'extraArgs.session-id',
      'extraArgs.fork-session',
      'extraArgs.resume-session-at'
    ],
    // The SDK also takes `settings` as the path of a settings file.
    wholeValueKeys: ['settings']
  },
  images: { steer: true },
  toolImages: { hostTools: true },
  toolUi: { readResource: true, callTool: true },
  handoff: { deliver: true, inlineContext: false },
  fork: { latest: true, throughTurn: true, ephemeral: false },
  changeModel: true,
  hostTools: 'changeable',
  vendorTurns: true,
  // Held work: background tasks (shells, agents, Monitor) from Claude's task
  // frames, cancelled with stop_task and read with get_task_output; crons
  // and wakeups from the read-only Stop hook's list and the model's own
  // tool results. Claude lists neither on request and cancels no schedule.
  // Crons come back when the conversation resumes; wakeups don't.
  work: {
    kinds: ['task', 'schedule'],
    list: [],
    cancel: ['task'],
    cancelAll: false,
    readOutput: true,
    queuedControls: [],
    survivesRestart: ['schedule'],
    resumesOnReopen: true
  },
  turnDiff: false,
  continueTurn: false,
  limitReset: 'exact',
  questions: {
    multiple: true,
    multiSelect: true,
    descriptions: true,
    text: true
  },
  approvalNotes: true,
  messageRoles: ['user'],
  compaction: { instructions: true, whileTurnRuns: 'waits' },
  goals: {
    setStartsTurn: true,
    acrossTurns: false,
    state: false,
    pause: false,
    tokenBudget: false
  },
  commandsFromText: true,
  commands: { withoutSession: true },
  vendorTools: {
    changeable: true,
    helpers: ['leave', 'off'],
    questions: ['leave', 'off'],
    memory: ['leave', 'off']
  }
} satisfies ProviderSupport

type KeeperLaunch = {
  pathToClaudeCodeExecutable: string
  nodePath: string
  workerPath: string
  sdkDirectory: string
  env: Record<string, string>
}
const createClaude = (input: {
  clientName: string
  explicitPath?: string
  home?: string
  directory: string | null
  report: ReportLine
}) => {
  const { clientName, explicitPath, home, directory, report } = input
  const installs = createInstallRegistry(claudeSetup, claudeProviderId, {
    report,
    ...(directory === null ? {} : { afterShell: installSdk(directory) })
  })
  const sdkInstalls =
    directory === null
      ? null
      : createInstallRegistry(sdkOnlyRecipe, claudeProviderId, {
          report,
          runInProcess: installSdk(directory)
        })
  const installed = (): boolean => directory !== null && sdkInstalled(directory)
  const signIns = new Set<Promise<void>>()
  const checks = new AbortController()
  const observed: Observed = {
    chain: Promise.resolve(),
    closed: false,
    signing: null,
    probe: null
  }

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = observed.chain.then(work, work)
    observed.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const childEnv = (): Record<string, string> =>
    ClaudeEnvironment.base({
      clientName,
      ...(home === undefined ? {} : { home })
    })

  const findBinary = (): string =>
    findExecutable({
      name: 'claude',
      ...(explicitPath === undefined ? {} : { explicitPath })
    })

  const locate = (): string | ClaudeEvidence => {
    try {
      return findBinary()
    } catch (error) {
      if (error instanceof HyperFailure && error.kind === 'not-installed') {
        return { kind: 'missing' }
      }
      throw error
    }
  }

  const runClaude = (
    bin: string,
    args: readonly string[],
    signal: AbortSignal,
    env: Record<string, string> = childEnv()
  ): Promise<CommandOutput> =>
    runCommand({
      argv: [bin, ...args],
      signal: AbortSignal.any([checks.signal, signal]),
      env
    })

  // Check folders whose probe has answered and whose Claude is still
  // closing. close waits for every one, so none is left behind.
  const probeFolderRemovals = new Set<Promise<void>>()

  // Removes a probe's folder in the background once its Claude has exited,
  // never while it runs: Claude reads its working folder until it exits.
  // `exited` is the child's real 'exit', seen through the spawn hook, not the
  // SDK's return(): that settles within about 2 s whether or not Claude is
  // still running. After the shutdown grace, the probe is stopped with
  // close(), the folder is removed, and the overrun is reported. The grace
  // outlasts the SDK's own escalation:
  // stdin EOF, ~2 s grace, SIGTERM, then SIGKILL 5 s later. Account probes
  // may overlap: one Claude can still be closing while the next starts, so
  // at most about two run at once, each in its own private folder. Never
  // rejects.
  const removeAfterExit = (
    folder: PrivateFolder,
    closing: ProbeClosing | null
  ): void => {
    const removal = (async () => {
      if (closing !== null) {
        const clock: { timer?: ReturnType<typeof setTimeout> } = {}
        const ended = await Promise.race([
          closing.exited.then(() => 'exited' as const),
          new Promise<'deadline'>(resolve => {
            clock.timer = setTimeout(
              () => resolve('deadline'),
              probeShutdownWaitMs
            )
          })
        ])
        clearTimeout(clock.timer)
        if (ended === 'deadline') {
          tryit(closing.stop)()
          reportProbeFolder(report, 'shutdown-deadline', folder.path, closing)
        }
      }
      await removeFolder(report, folder)
    })().catch(() => reportProbeFolder(report, 'remove-failed', folder.path))
    probeFolderRemovals.add(removal)
    void removal.then(() => probeFolderRemovals.delete(removal))
  }

  const probeFoldersRemoved = async (): Promise<void> => {
    while (probeFolderRemovals.size > 0) {
      await Promise.all(probeFolderRemovals)
    }
  }

  // The SDK's type is a claim about Claude's reply. readAccount parses it.
  // One short-lived Claude process that never gets a prompt. `read` asks
  // it what the caller needs. It runs in its own
  // new folder. The result or failure is returned as soon as Claude has been
  // told to close; the folder is removed in the background after it exits.
  const probeClaude = async <T>(
    bin: string,
    read: (session: Query) => Promise<T>,
    signal: AbortSignal
  ): Promise<T> => {
    if (checks.signal.aborted || signal.aborted) {
      throw claudeFailure('cancelled', 'The command was cancelled.')
    }
    const folder = await accountWorkingFolder()
    const shutdown: ProbeShutdown = { closing: null }
    try {
      return await probeClaudeIn(folder.path, bin, read, shutdown, signal)
    } finally {
      removeAfterExit(folder, shutdown.closing)
    }
  }

  const probeClaudeIn = async <T>(
    folder: string,
    bin: string,
    read: (session: Query) => Promise<T>,
    shutdown: ProbeShutdown,
    inputSignal: AbortSignal,
    // User settings carry the user's sign-in setup, as in their real sessions;
    // project and local settings would come from the probe's folder, so an
    // account read never takes them. A read about a folder passes its own.
    about: Record<string, unknown> = { settingSources: ['user'] }
  ): Promise<T> => {
    const promptGate: { open: () => void } = { open: () => undefined }
    const promptEnded = new Promise<void>(resolve => {
      promptGate.open = resolve
    })
    // biome-ignore lint/correctness/useYield: probe never sends a prompt
    const prompt = (async function* (): AsyncGenerator<
      SDKUserMessage,
      void,
      void
    > {
      await promptEnded
    })()
    inputSignal.throwIfAborted()
    const { query } = await loadClaudeSdk(directory)
    inputSignal.throwIfAborted()
    const probeStderr = keepTail()
    const env = childEnv()
    const child = probeProcess(env, probeStderr.add, report)
    const session = query({
      prompt,
      options: {
        pathToClaudeCodeExecutable: bin,
        persistSession: false,
        allowedTools: [],
        settings: { disableAllHooks: true },
        mcpServers: {},
        // A machine-wide managed MCP config already isolates servers, and Claude
        // Code refuses strict mode beside it. Only its presence is checked.
        ...(hasManagedMcpConfig() ? {} : { strictMcpConfig: true }),
        ...about,
        cwd: folder,
        env,
        spawnClaudeCodeProcess: child.spawn
      }
    })
    const probe: AccountProbe = { close: () => session.close() }
    observed.probe = probe
    const endPrompt = async (): Promise<void> => {
      promptGate.open()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          prompt.return(undefined).then(
            () => undefined,
            () => undefined
          ),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, promptEndTimeoutMs)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const cancelState: { reject: ((error: HyperFailure) => void) | null } = {
      reject: null
    }
    const signal = AbortSignal.any([checks.signal, inputSignal])
    const onAbort = (): void => {
      cancelState.reject?.(
        claudeFailure('cancelled', 'The command was cancelled.')
      )
    }
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancelState.reject = reject
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      // A synchronous SDK failure follows the same cleanup path as a rejection.
      // With the spawn hook the SDK keeps no stderr tail: when Claude exited
      // before answering, the failure carries the one Hyper kept.
      const init = Promise.resolve()
        .then(() => tryit(read)(session))
        .then(([error, value]) => {
          if (error !== undefined) {
            throw probeExitFailure(error, child.exit(), probeStderr.text())
          }
          return value
        })
      return await Promise.race([init, cancelled])
    } finally {
      signal.removeEventListener('abort', onAbort)
      cancelState.reject = null
      if (observed.probe === probe) observed.probe = null
      try {
        probe.close()
      } finally {
        // close() starts SDK teardown and return() finishes it. Neither is
        // waited on: the folder waits for Claude's own exit, the answer for
        // nothing. Neither endPrompt nor tryit rejects.
        void endPrompt().then(async () => {
          await tryit(() => session.return())()
        })
        shutdown.closing = {
          exited: child.exited(),
          stop: probe.close,
          pid: child.pid,
          exit: child.exit
        }
      }
    }
  }

  // The folder's commands and skills, asked of a Claude Code that is sent no
  // message: it runs no hook, saves no conversation and spends no turn.
  // With a session's settings, the probe is started the way that session's
  // agent is: its harness options, setting sources and MCP servers.
  const listCommands = ({
    folder,
    settings,
    signal
  }: {
    folder: string
    settings?: Readonly<Record<string, unknown>>
    signal: AbortSignal
  }): Promise<CommandList> =>
    exclusive(async () => {
      signal.throwIfAborted()
      const sources = settings?.['settingSources']
      const servers = settings?.['mcpServers']
      // The session's own options, except those that would save a
      // conversation, resume one or run its hooks: this is only a read.
      const {
        persistSession: _persist,
        resume: _resume,
        settings: native,
        ...harness
      } = settings === undefined ? {} : harnessOptionsFor(settings, 'claude')
      const rows = await probeClaudeIn(
        folder,
        findBinary(),
        session => session.supportedCommands(),
        { closing: null },
        signal,
        {
          ...harness,
          settings: {
            ...(native !== null &&
            typeof native === 'object' &&
            !Array.isArray(native)
              ? native
              : {}),
            disableAllHooks: true
          },
          settingSources: Array.isArray(sources)
            ? sources
            : ['user', 'project', 'local'],
          ...(servers !== null &&
          typeof servers === 'object' &&
          Object.keys(servers).length > 0
            ? { mcpServers: servers, strictMcpConfig: false }
            : {})
        }
      )
      return claudeCommandList(rows as unknown as JsonValue)
    })

  const readInitialization = (
    bin: string,
    signal: AbortSignal
  ): Promise<SDKControlInitializeResponse> =>
    probeClaude(bin, session => session.initializationResult(), signal)

  // Plan limits on demand. Only the limits are read: the transcript scan
  // that fills `behaviors` is skipped. Spends no turn.
  const readPlanLimits = (bin: string, signal: AbortSignal) =>
    probeClaude(
      bin,
      async session => {
        await session.initializationResult()
        const usage =
          await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(
            { skipBehaviors: true }
          )
        if (usage.rate_limits_available === false)
          return { kind: 'not-reported' as const }
        return {
          kind: 'read' as const,
          limits: ClaudeLimits.plan(usage, Date.now())
        }
      },
      signal
    )

  const readVersion = (
    bin: string,
    signal: AbortSignal,
    env: Record<string, string> = childEnv()
  ): Promise<VersionRead> =>
    (async (): Promise<VersionRead> => {
      const output = await runClaude(bin, ['--version'], signal, env)
      if (output.status !== 0) {
        throw claudeFailure(
          'provider-unavailable',
          `Claude could not report its version.${tail(output)}`,
          output
        )
      }
      return {
        version:
          readVersionToken(output.stdout) ?? readVersionToken(output.stderr)
      }
    })()

  const readAuth = async (
    bin: string,
    signal: AbortSignal
  ): Promise<AuthStatus> => {
    const output = await runClaude(bin, ['auth', 'status', '--json'], signal)
    const parsed = parseAuthStatus(output.stdout)
    const signedOut = output.status === 1 && parsed?.loggedIn === false
    if (parsed !== null && (output.status === 0 || signedOut)) return parsed
    throw claudeFailure(
      'provider-unavailable',
      'Claude could not report whether it is signed in.',
      output
    )
  }

  const readAccount = async (bin: string, signal: AbortSignal) => {
    const init = await readInitialization(bin, signal)
    const account = initAccountSchema.safeParse(init)
    if (!account.success)
      throw claudeFailure(
        'provider-unavailable',
        'Claude did not report a signed-in account.',
        account.error
      )
    return accountStatus(account.data.account)
  }
  const readFresh = async (signal: AbortSignal): Promise<Probe> => {
    const located = locate()
    if (typeof located !== 'string') return { status: located }
    const [, version] = await tryit(() => readVersion(located, signal))()
    signal.throwIfAborted()
    if (!installed()) return { status: { kind: 'missing' } }
    const auth = await readAuth(located, signal)
    const method = methodOf(auth)
    const signIn = !auth.loggedIn
      ? { kind: 'signed-out' as const }
      : !supportsSignIn(claudeProviderId, method, methods)
        ? {
            kind: 'signed-in' as const,
            method,
            account: { plan: null, email: null }
          }
        : { ...(await readAccount(located, signal)), method }
    return {
      status: {
        kind: 'installed',
        ...(version?.version == null ? {} : { version: version.version }),
        signIn
      }
    }
  }

  const requireBinary = (): Promise<string> =>
    exclusive(async () => findBinary())

  const startSignIn = async (
    options: Parameters<
      NonNullable<ProviderAccount<string>['signIn']>['start']
    >[0]
  ): Promise<SignIn> => {
    const lane = resolveLaunchLane(claudeSetup, claudeStartableLaneIds, options)
    const args = claudeLaunch[lane]
    const signInLane = resolveSignInLane(claudeSetup, options)
    if (observed.closed) {
      throw claudeFailure('cancelled', 'The command was cancelled.')
    }
    if (observed.signing !== null) {
      throw claudeFailure(
        'already-running',
        'A sign-in is already in progress.'
      )
    }
    const attempt: SignInAttempt = {
      cancelRequested: false,
      releaseCancel: () => undefined,
      urlSettled: false,
      publishUrl: () => undefined,
      failUrl: () => undefined,
      failure: null,
      running: null,
      exitReset: null,
      folder: null
    }
    const cancelWait = new Promise<void>(resolve => {
      attempt.releaseCancel = resolve
    })
    const current: SignInRun = {
      lane: signInLane,
      running: null,
      done: Promise.resolve(),
      cancel: () => {
        attempt.cancelRequested = true
        attempt.releaseCancel()
        const held = current.running
        if (held !== null) void stopQuiet(held)
      }
    }
    observed.signing = current
    const onAbort = () => current.cancel()
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
    const urlReady = new Promise<string>((resolve, reject) => {
      attempt.publishUrl = url => {
        if (attempt.urlSettled) return
        attempt.urlSettled = true
        resolve(url)
      }
      attempt.failUrl = error => {
        if (attempt.urlSettled) return
        attempt.urlSettled = true
        reject(error)
      }
    })
    const finished = (async (): Promise<SignInOutcome> => {
      try {
        if (attempt.cancelRequested) {
          throw claudeFailure('cancelled', 'The sign-in was cancelled.')
        }
        const bin = await requireBinary()
        if (attempt.cancelRequested) {
          throw claudeFailure('cancelled', 'The sign-in was cancelled.')
        }
        const folder = await accountWorkingFolder()
        attempt.folder = folder
        if (attempt.cancelRequested) {
          throw claudeFailure('cancelled', 'The sign-in was cancelled.')
        }
        const running = await startAttached({
          argv: [bin, 'auth', 'login', ...args],
          env: { ...childEnv(), BROWSER: 'true' },
          cwd: folder.path
        })
        attempt.running = running
        void running.exited.then(() => {
          attempt.exitReset = removeFolder(report, folder)
        })
        current.running = running
        drain(running.stderr)
        const signInStderr = keepTail()
        running.stderr.on('data', signInStderr.add)
        if (attempt.cancelRequested) {
          throw claudeFailure('cancelled', 'The sign-in was cancelled.')
        }
        const found = await collectUrl({
          stdout: running.stdout,
          exited: running.exited,
          cancel: cancelWait,
          readUrl: SignInUrl.read,
          unreadable: cause =>
            claudeFailure(
              'provider-unavailable',
              cause instanceof RangeError
                ? `Claude sign-in response exceeded runtime capacity: ${cause.message}`
                : 'Claude sent a sign-in response that could not be read.',
              cause
            )
        })
        if (found.kind === 'cancelled' || attempt.cancelRequested) {
          throw claudeFailure('cancelled', 'The sign-in was cancelled.')
        }
        if (found.kind === 'exited') {
          throw claudeFailure(
            'provider-unavailable',
            'Claude did not start signing in.',
            exitEvidence(found.status, signInStderr.text())
          )
        }
        attempt.publishUrl(found.url)
        const completion = await waitForExit({
          exited: running.exited,
          cancel: cancelWait
        })
        if (completion.kind === 'cancelled' || attempt.cancelRequested) {
          return 'cancelled'
        }
        if (completion.status !== 0) {
          throw claudeFailure(
            'provider-unavailable',
            'Claude did not finish signing in.',
            exitEvidence(completion.status, signInStderr.text())
          )
        }
        const auth = await readAuth(bin, options?.signal ?? checks.signal)
        if (!isSubscriptionSignIn(auth)) {
          throw claudeFailure(
            'provider-unavailable',
            'Claude did not finish signing in.',
            `auth ${auth.loggedIn ? 'in' : 'out'} ${auth.authMethod ?? ''}`
          )
        }
        catalogueValue = null
        catalogueGeneration++
        return 'signed-in'
      } catch (error) {
        if (attempt.cancelRequested) {
          attempt.failure = claudeFailure(
            'cancelled',
            'The sign-in was cancelled.'
          )
          return 'cancelled'
        }
        attempt.failure = asClaudeFailure(error)
        throw attempt.failure
      } finally {
        const held = attempt.running
        current.running = null
        if (observed.signing === current) observed.signing = null
        await stopQuiet(held)
        if (attempt.running === null && attempt.folder !== null) {
          await removeFolder(report, attempt.folder)
        }
        if (attempt.failure !== null && !attempt.urlSettled) {
          attempt.failUrl(attempt.failure)
        }
        if (!attempt.urlSettled && attempt.failure === null) {
          attempt.failUrl(
            claudeFailure('other', 'Claude could not start signing in.')
          )
        }
        await attempt.exitReset
      }
    })()
    current.done = finished.then(
      () => undefined,
      () => undefined
    )
    const done = current.done
    void done.finally(() =>
      options.signal.removeEventListener('abort', onAbort)
    )
    signIns.add(done)
    void done.then(() => signIns.delete(done))
    const url = await urlReady
    return signInResult({
      url,
      next: 'open-link',
      lane: options?.lane,
      finished
    })
  }

  const cancelSignIn = async (): Promise<void> => {
    observed.signing?.cancel()
  }

  const submitSignIn = async (
    inputs: Record<string, string>
  ): Promise<void> => {
    const signing = observed.signing
    const running = signing?.running ?? null
    if (signing === null || running === null) {
      throw new HyperFailure(
        'invalid-request',
        'No sign-in is waiting for input.'
      )
    }
    const { code } = resolveAfterLinkInputs(signing.lane, inputs)
    if (code === undefined) {
      throw new HyperFailure('invalid-request', inputRequired)
    }
    await writeLine({
      stdin: running.stdin,
      value: code,
      unwritable: cause =>
        claudeFailure(
          'provider-unavailable',
          'Claude could not receive the sign-in code.',
          cause
        )
    })
  }

  // The initialize probe lists models without starting a turn.
  const probeCatalogue = async (bin: string, signal: AbortSignal) => {
    const init = await readInitialization(bin, signal)
    const built = ClaudeCatalogue.fromInit(init, Date.now())
    return { status: built.status, catalogue: built.catalogue }
  }

  let catalogueValue: Catalogue | null = null
  let catalogueGeneration = 0
  const readCatalogue = (signal: AbortSignal, refresh: boolean) =>
    exclusive(async () => {
      signal.throwIfAborted()
      if (!refresh && catalogueValue !== null) return catalogueValue
      const located = findBinary()
      if (!installed())
        throw claudeFailure(
          'not-installed',
          'Claude Agent SDK is not installed.'
        )
      const generation = ++catalogueGeneration
      const probed = await probeCatalogue(located, signal)
      if (generation === catalogueGeneration) catalogueValue = probed.catalogue
      return probed.catalogue
    })
  const catalogue = (options: {
    refresh?: boolean
    signal: AbortSignal
  }): Promise<Catalogue> => {
    if (options.signal.aborted) return Promise.reject(options.signal.reason)
    if (options.refresh === true) catalogueGeneration++
    if (options.refresh !== true && catalogueValue !== null)
      return Promise.resolve(catalogueValue)
    return readCatalogue(options.signal, options.refresh === true)
  }

  const closeServices = async (): Promise<void> => {
    observed.closed = true
    checks.abort()
    const probe = observed.probe
    observed.probe = null
    const signing = observed.signing
    const held = signing?.running ?? null
    signing?.cancel()
    const stopped = await Promise.allSettled([
      installs.stopAll({ settlePending: true }),
      sdkInstalls?.stopAll({ settlePending: true }),
      stopQuiet(held),
      ...signIns,
      Promise.resolve().then(() => probe?.close()),
      observed.chain
    ])
    await probeFoldersRemoved()
    const failed = stopped.find(result => result.status === 'rejected')
    if (failed !== undefined) throw failed.reason
  }

  const install: Provider['install'] = async options => {
    // Without a data folder there is nowhere to put the SDK, so only the CLI
    // counts here: installing it again would not help.
    const state = async () =>
      typeof locate() !== 'string' || (directory !== null && !installed())
        ? ('missing' as const)
        : ('current' as const)
    if (installs.isRunning()) {
      return installs.begin({
        state,
        explicitExecutable: explicitPath !== undefined,
        ...(options?.signal === undefined ? {} : { signal: options.signal })
      })
    }
    if (sdkInstalls !== null && directory !== null) {
      if (sdkInstalls.isRunning()) {
        return sdkInstalls.begin({
          state,
          explicitExecutable: false,
          ...(options?.signal === undefined ? {} : { signal: options.signal })
        })
      }
      const cliReady = await exclusive(async () => {
        const located = locate()
        if (typeof located !== 'string') return false
        return true
      })
      if (cliReady && !sdkInstalled(directory)) {
        return sdkInstalls.begin({
          state,
          explicitExecutable: false,
          ...(options?.signal === undefined ? {} : { signal: options.signal })
        })
      }
    }
    return installs.begin({
      state,
      explicitExecutable: explicitPath !== undefined,
      ...(options?.signal === undefined ? {} : { signal: options.signal })
    })
  }

  const cancelInstall: Provider['cancelInstall'] = async cancelInput => {
    await installs.cancel(cancelInput)
    await sdkInstalls?.cancel(cancelInput)
  }

  const status: ProviderAccount<Method>['read'] = signal =>
    exclusive(async () => {
      signal.throwIfAborted()
      return (await readFresh(signal)).status
    })

  const limits = (signal: AbortSignal) =>
    exclusive(async () => {
      signal.throwIfAborted()
      const located = locate()
      if (typeof located !== 'string' || !installed())
        return { kind: 'not-installed' as const }
      try {
        const result = await readPlanLimits(located, signal)
        if (
          result.kind === 'not-reported' &&
          !(await readAuth(located, signal)).loggedIn
        )
          return { kind: 'signed-out' as const }
        return result
      } catch (error) {
        if (error instanceof HyperFailure && error.kind === 'signed-out')
          return { kind: 'signed-out' as const }
        throw error
      }
    })

  // The binary whose version decides the offer: present only while the data
  // folder lacks the SDK, which is the only time the offer depends on it.
  const offerBinary = (): string | null => {
    if (sdkInstalls === null || directory === null || sdkInstalled(directory))
      return null
    const found = locate()
    return typeof found === 'string' ? found : null
  }

  const currentSetup = (): ResolvedProviderSetup => {
    const located = offerBinary()
    if (sdkInstalls !== null && located !== null) {
      return sdkInstalls.setup(false)
    }
    return installs.setup(explicitPath !== undefined)
  }

  const settleSetup: NonNullable<Provider['settleSetup']> = async () =>
    currentSetup()

  const deleteScratch: NonNullable<HarnessProvider['deleteScratch']> = async ({
    vendorSessionId,
    settings,
    nodeBinary,
    preserveUsage
  }) => {
    const folder = settings['folder']
    if (typeof folder !== 'string' || !isAbsolute(folder))
      throw new Error(
        'Claude scratch deletion requires an absolute workspace folder.'
      )
    if (directory === null || !sdkInstalled(directory)) return 'skipped'
    await preserveUsage(
      await readClaudeScratchHistory(
        home === undefined ? {} : { home },
        vendorSessionId
      )
    )
    const output = await runClaude(
      nodeBinary,
      [
        fileURLToPath(new URL('./worker-main.js', import.meta.url)),
        directory,
        '--delete-scratch',
        vendorSessionId,
        folder
      ],
      checks.signal,
      ClaudeEnvironment.forSession(childEnv())
    )
    if (output.status === 2) return 'skipped'
    if (output.status !== 0)
      throw new Error(
        output.stderr.trim() || 'Claude did not confirm scratch deletion.'
      )
    return 'deleted'
  }

  return {
    id: claudeProviderId,
    support: claudeSupport,
    displayName: claudeDisplayName,
    company: 'Anthropic',
    parseModelId: ClaudeModelId.parse,
    get setup() {
      return currentSetup()
    },
    settleSetup,
    install,
    cancelInstall,
    account: {
      methods,
      read: status,
      checkForUpdate: async () => ({ kind: 'not-reported' as const }),
      signIn: {
        start: startSignIn,
        cancel: cancelSignIn,
        submit: submitSignIn
      },
      limits
    },
    models: { catalogue },
    commands: { list: listCommands },
    usageHistory: () => claudeHistory(home === undefined ? {} : { home }),
    deleteScratch,
    close: closeServices,
    async launch(nodeBinary: string): Promise<KeeperLaunch> {
      const executable = findBinary()
      if (directory === null || !sdkInstalled(directory))
        throw claudeFailure(
          'not-installed',
          'Claude Agent SDK is not installed.'
        )
      return {
        pathToClaudeCodeExecutable: executable,
        nodePath: nodeBinary,
        workerPath: fileURLToPath(new URL('./worker-main.js', import.meta.url)),
        sdkDirectory: directory,
        env: ClaudeEnvironment.forSession(childEnv())
      }
    }
  }
}

const hasManagedMcpConfig = (): boolean => existsSync(claudeManagedMcpPath())

/** @internal Construct the harness services without registration. */
export const createClaudeServices = (
  options: ProviderOptions,
  report: ReportLine = silent
) => {
  if (options.clientName.length === 0) {
    throw claudeFailure('invalid-request', 'The client name is not valid.')
  }
  return createClaude({
    report,
    clientName: options.clientName,
    ...(options.executable === undefined
      ? {}
      : { explicitPath: options.executable }),
    ...(options.home === undefined
      ? {}
      : { home: requireDirectory(options.home) }),
    directory:
      options.dataDirectory === undefined
        ? null
        : dataFolder.provider(options.dataDirectory, claudeProviderId)
  })
}

export const claudeMetadata = {
  id: claudeProviderId,
  support: claudeSupport,
  displayName: claudeDisplayName,
  company: 'Anthropic',
  parseModelId: ClaudeModelId.parse,
  get setup() {
    return newInstallRegistry(claudeProviderId).setup()
  }
}
