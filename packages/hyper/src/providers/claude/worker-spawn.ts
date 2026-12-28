import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type {
  SpawnedProcess,
  SpawnOptions
} from '@anthropic-ai/claude-agent-sdk'
import { captureThrownError } from '../../failure.js'
import {
  processStartOf,
  type RecordedProcess,
  signalProcessGroup,
  startAttached,
  stopProcess
} from '../../platform/index.js'
import { ClaudeStdout } from './stdout.js'

/** SDK spawn hook owned by the worker; it reports the tracked child identity. */
export const createClaudeWorkerSpawn =
  (input: {
    environment: Record<string, string>
    report: (value: unknown) => void
    record: (value: {
      pid: number
      start: ReturnType<typeof processStartOf>
    }) => Promise<void>
  }) =>
  (options: SpawnOptions): SpawnedProcess => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const events = new EventEmitter()
    events.on('error', () => undefined)
    stdin.on('error', () => undefined)
    stdout.on('error', () => undefined)
    const state: {
      process: RecordedProcess | null
      killed: boolean
      pending: NodeJS.Signals | null
      exitCode: number | null
      signalCode: NodeJS.Signals | null
    } = {
      process: null,
      killed: false,
      pending: null,
      exitCode: null,
      signalCode: null
    }
    const spawned = {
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
      kill(signal: NodeJS.Signals) {
        if (state.exitCode !== null || state.signalCode !== null) return false
        state.killed = true
        if (state.process === null) {
          state.pending = signal
          return true
        }
        try {
          signalProcessGroup(state.process.owned, signal)
          return true
        } catch {
          return false
        }
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        events.on(event, listener)
      },
      once(event: string, listener: (...args: unknown[]) => void) {
        events.once(event, listener)
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        events.off(event, listener)
      }
    } as SpawnedProcess
    const abort = () => {
      spawned.kill('SIGTERM')
    }
    if (options.signal.aborted) abort()
    else options.signal.addEventListener('abort', abort, { once: true })
    const failed = (cause: unknown) => {
      state.killed = true
      stdin.end()
      stdout.end()
      try {
        input.report({
          kind: 'process-error',
          message:
            cause instanceof Error && cause.cause instanceof Error
              ? cause.cause.message
              : cause instanceof Error
                ? cause.message
                : String(cause),
          error: captureThrownError(cause)
        })
      } catch {
        /* The connection is gone. */
      }
      events.emit(
        'error',
        cause instanceof Error ? cause : new Error(String(cause))
      )
    }
    void startAttached({
      argv: [options.command, ...options.args],
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: Object.fromEntries(
        Object.entries({ ...input.environment, ...options.env }).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
      recordStart: true,
      detached: false
    })
      .then(async started => {
        state.process = started
        started.stdin.on('error', () => undefined)
        started.stdout.on('error', () => undefined)
        started.stderr.on('error', () => undefined)
        const stderrDecoder = new StringDecoder('utf8')
        started.stderr.on('data', (chunk: Buffer) => {
          const text = stderrDecoder.write(chunk)
          if (text.length > 0) {
            try {
              input.report({ kind: 'process-stderr', text })
            } catch {
              /* Connection ended. */
            }
          }
        })
        const staged = new PassThrough()
        staged.on('error', () => undefined)
        const bridge = ClaudeStdout.bridge({
          child: started.stdout,
          sdk: staged,
          ended: () => undefined
        })
        void started.exited.then(() => bridge.childExited())
        try {
          await input.record({
            pid: started.pid,
            start: processStartOf(started)
          })
        } catch (cause) {
          spawned.kill('SIGTERM')
          await stopProcess({
            pid: started.pid,
            start: processStartOf(started),
            exited: started.exited
          }).catch(() => undefined)
          failed(cause)
          return
        }
        if (state.pending !== null) spawned.kill(state.pending)
        staged.pipe(stdout)
        stdin.pipe(started.stdin)
        void started.exited.then(exit => {
          options.signal.removeEventListener('abort', abort)
          state.exitCode = exit.status
          state.signalCode = exit.signal
          state.killed = true
          stdin.unpipe(started.stdin)
          stdin.end()
          try {
            input.report({ kind: 'process-exit', exit })
          } catch {
            /* The connection is gone. */
          }
          events.emit('exit', exit.status, exit.signal)
        })
      }, failed)
      .catch(failed)
    return spawned
  }
