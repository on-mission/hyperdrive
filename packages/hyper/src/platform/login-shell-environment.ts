import { type ChildProcess, spawn } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { basename, delimiter, isAbsolute } from 'node:path'
import { Readable } from 'node:stream'
import { tryit, unique } from 'radash'
import { unreachable } from '../failure.js'
import { hostOperatingSystem } from './host.js'

// Moves our pipe from fd 3 to 20, then becomes the user's shell. Bash closes
// 3 to 19 when it starts as an interactive login shell, and profiles that time
// themselves reuse 3. Node cannot place a pipe that high itself.
const launcher = 'exec "$0" -ilc "$1" 20>&3 3>&-'
// One external command, so every shell parses it the same. It writes each
// exported variable as NAME=value and a NUL, then one more NUL as the end.
// Not sh: dash takes no two-digit descriptor, and Linux cannot open a socket,
// which our pipe is, through /dev/fd. -p keeps bash from running a BASH_ENV
// file, which could change the answer. macOS 13's env may lack -0.
const command = `/bin/bash -pc 'while IFS= read -r name; do printf "%s=%s\\0" "$name" "\${!name}" >&20; done < <(compgen -e); printf "\\0" >&20'`
const discarded = new Set(['_', 'SHLVL', 'PWD', 'OLDPWD'])
const exitDrainMs = 250
const defaultAnswerGraceMs = 2_000
const killGraceMs = 1_000

type Outcome =
  | { kind: 'found'; environment: Readonly<Record<string, string>> }
  | { kind: 'failed'; reason: string }
  | { kind: 'cancelled' }

type ShellRun = {
  outcome: Promise<Outcome>
  /**
   * After an answer, kills only a shell that is still running. Otherwise
   * kills the whole group. Does nothing once the run has ended.
   */
  kill: () => void
}

// The shell to use when neither the user record nor SHELL names one. macOS
// has shipped zsh as the default since 10.15; Linux has no zsh by default,
// but every Linux has /bin/sh. Windows has no login shell: `read` never
// asks one there, so it never gets here.
const fallbackShell = (): string => {
  switch (hostOperatingSystem()) {
    case 'macos':
      return '/bin/zsh'
    case 'linux':
      return '/bin/sh'
    case 'windows':
      throw new Error('Windows has no login shell to ask.')
  }
}

const userShell = (): string => {
  const [, user] = tryit(() => userInfo())()
  return user?.shell || process.env['SHELL'] || fallbackShell()
}

const spawnFailure = (error: Error): string => `spawn failed: ${String(error)}`

// Runs the shell once. What its profile prints goes to /dev/null, not to us.
const askShell = (shell: string, answerGraceMs: number): ShellRun => {
  const [spawnError, child] = tryit(
    (): ChildProcess =>
      spawn('/bin/bash', ['-pc', launcher, shell, command], {
        cwd: homedir(),
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe']
      })
  )()
  if (spawnError !== undefined) {
    return {
      outcome: Promise.resolve({
        kind: 'failed',
        reason: spawnFailure(spawnError)
      }),
      kill: () => undefined
    }
  }

  // Node sets no stdio when the process is out of file descriptors.
  const [, stream] = tryit(() => child.stdio[3])()
  const pipe = stream instanceof Readable ? stream : undefined
  const outcome = Promise.withResolvers<Outcome>()
  const state: {
    phase: 'reading' | 'answered' | 'failed' | 'ended'
    bytes: Buffer
    timer: NodeJS.Timeout | undefined
  } = { phase: 'reading', bytes: Buffer.alloc(0), timer: undefined }

  // One step is ever due: the drain or one of the graces.
  const next = (ms: number, step: () => void): void => {
    clearTimeout(state.timer)
    state.timer = setTimeout(step, ms)
    state.timer.unref()
  }
  const signalGroup = (signal: NodeJS.Signals): void => {
    const { pid } = child
    if (pid === undefined) return
    // A failure means the group has gone.
    tryit(() => process.kill(-pid, signal))()
  }
  const finish = (): void => {
    state.phase = 'ended'
    clearTimeout(state.timer)
    process.removeListener('exit', kill)
  }
  const kill = (): void => {
    if (state.phase === 'ended') return
    const answered = state.phase === 'answered'
    finish()
    if (answered) {
      // Only the shell is ours; what the profile started is the user's.
      // Node sends nothing once the shell has exited.
      child.kill('SIGKILL')
    } else {
      signalGroup('SIGKILL')
      pipe?.destroy()
    }
    // Changes nothing when the outcome is already known.
    outcome.resolve({ kind: 'cancelled' })
  }
  process.once('exit', kill)
  const answer = (environment: Readonly<Record<string, string>>): void => {
    state.phase = 'answered'
    // A background job may hold the other end; it must not keep us open.
    pipe?.destroy()
    outcome.resolve({ kind: 'found', environment })
    next(answerGraceMs, kill)
  }
  const fail = (reason: string): void => {
    if (state.phase !== 'reading') return
    state.phase = 'failed'
    pipe?.destroy()
    outcome.resolve({ kind: 'failed', reason })
    signalGroup('SIGTERM')
    next(killGraceMs, kill)
  }

  const failExited = (): void => {
    const { exitCode, signalCode } = child
    const how =
      signalCode === null ? `exit code ${exitCode}` : `signal ${signalCode}`
    fail(`shell exited without environment, ${how}`)
  }

  pipe?.on('data', (chunk: Buffer) => {
    if (state.phase !== 'reading') return
    try {
      state.bytes = Buffer.concat([state.bytes, chunk])
    } catch (cause) {
      return fail(`runtime could not buffer the answer: ${String(cause)}`)
    }
    const end = state.bytes.indexOf('\0\0')
    if (end === -1) return
    const environment: Record<string, string> = Object.create(null)
    let records: string[]
    try {
      records = state.bytes.subarray(0, end).toString('utf8').split('\0')
    } catch (cause) {
      return fail(`runtime could not decode the answer: ${String(cause)}`)
    }
    for (const record of records) {
      const equal = record.indexOf('=')
      if (equal < 1) return fail('invalid answer')
      const name = record.slice(0, equal)
      if (!discarded.has(name)) environment[name] = record.slice(equal + 1)
    }
    const folders = unique(
      (environment['PATH'] ?? '').split(delimiter).filter(isAbsolute)
    )
    if (folders.length === 0) fail('no absolute folders')
    else answer(environment)
  })
  pipe?.on('error', () => fail('pipe failed'))
  child.once('error', error => fail(spawnFailure(error)))
  // A background job may hold the pipe open and delay close past the exit.
  child.once('close', () => {
    if (state.phase === 'reading') failExited()
    else if (state.phase === 'answered') finish()
  })
  child.once('exit', () => {
    if (state.phase !== 'reading') return
    next(exitDrainMs, failExited)
  })
  return { outcome: outcome.promise, kill }
}

// Tests can supply a shell and cleanup grace here without adding package exports.
export const createLoginShellEnvironmentReader = (
  options: { shellPath?: string; answerGraceMs?: number } = {}
) => {
  type Hold = { report: (line: string) => void }
  const state: {
    environment: Readonly<Record<string, string>> | null
    read: { run: ShellRun; done: Promise<void> } | null
  } = { environment: null, read: null }
  const holds = new Set<Hold>()

  const settle = async (run: ShellRun, shellName: string): Promise<void> => {
    const startedAt = Date.now()
    const outcome = await run.outcome
    switch (outcome.kind) {
      case 'cancelled':
        return
      case 'failed': {
        const line = `Login shell environment: ${outcome.reason} (${shellName}, ${Date.now() - startedAt} ms). Using this process's own until it is reopened.`
        for (const hold of holds) tryit(hold.report)(line)
        return
      }
      case 'found':
        state.environment = outcome.environment
        return
      default:
        unreachable(outcome)
    }
  }
  const read = (): void => {
    // A Windows app already has the user's environment: nothing is captured,
    // and `environment()` stays null, so Hyper uses its own.
    if (hostOperatingSystem() === 'windows') return
    const shell = options.shellPath ?? userShell()
    const run = askShell(shell, options.answerGraceMs ?? defaultAnswerGraceMs)
    state.read = { run, done: settle(run, basename(shell)) }
  }

  return {
    /**
     * The first hold starts the read; releasing the last one stops it. A
     * failed read is not tried again while anyone holds: a later answer would
     * give a new process another environment than those already running.
     */
    hold: (report: (line: string) => void) => {
      const hold: Hold = { report }
      // Counted only once the read has started: a read that throws leaves
      // no hold behind to keep the reader on.
      if (holds.size === 0 && state.environment === null) read()
      holds.add(hold)
      return {
        /** Settles with the read, found or not. Never rejects. */
        firstRead: (): Promise<void> => state.read?.done ?? Promise.resolve(),
        release: (): void => {
          if (!holds.delete(hold) || holds.size > 0) return
          state.read?.run.kill()
          state.read = null
        }
      }
    },
    environment: (): Readonly<Record<string, string>> | null =>
      state.environment,
    isOn: (): boolean => holds.size > 0 || state.environment !== null
  }
}

export const loginShellEnvironment = createLoginShellEnvironmentReader()
