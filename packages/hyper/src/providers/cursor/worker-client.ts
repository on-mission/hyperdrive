import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HyperFailure } from '../../failure.js'
import { processEnvironment } from '../../platform/index.js'
import { CursorFailure } from './failure.js'
import { resolveInstalledSdk, sdkDirectory } from './sdk-install.js'
import { createWorkerFraming } from './worker-framing.js'
import { workerScript } from './worker-script.js'

export const workerPath = (directory: string): string =>
  join(sdkDirectory(directory), 'worker.mjs')

export const workerEnvironment = (): Record<string, string> => {
  const env = processEnvironment()
  for (const name of removedWorkerEnvironment) delete env[name]
  return env
}

const removedWorkerEnvironment = [
  // Hyper no longer reads it; removed so an older parent's value cannot reach a worker. Delete after one release.
  'HYPER_CURSOR_WORKER_PATH',
  'CURSOR_API_KEY',
  'GROK_BUILD_API_KEY',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_V8_COVERAGE',
  'ELECTRON_RUN_AS_NODE'
] as const

export type Reply = {
  id: number
  value?: unknown
  event?: string
  url?: string
  update?: unknown
  requestId?: number
  sessionId?: string
  callingSessionId?: string
  toolCallId?: string
  tool?: string
  input?: unknown
  error?: unknown
}

export type CursorWorker = {
  readonly isRunning: boolean
  readonly generation: number
  setNodeBinary: (nodeBinary: string) => void
  call: (
    op: string,
    args?: object,
    event?: (reply: Reply) => void,
    signal?: AbortSignal
  ) => Promise<unknown>
  stop: () => Promise<void>
}

type WorkerEnd =
  | { kind: 'error'; error: Error }
  | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }

// Why the worker ended, in text.
// The child's `error` is most often a failed spawn (ENOENT, EAGAIN, EMFILE).
const errorText = (error: Error): string => {
  const code = 'code' in error ? error.code : undefined
  return typeof code === 'string'
    ? `error ${code}: ${error.message}`
    : `error: ${error.message}`
}

const workerEndCause = (end: WorkerEnd, stderr: string): string => {
  const how =
    end.kind === 'error'
      ? errorText(end.error)
      : `exit code=${end.code ?? 'null'} signal=${end.signal ?? 'null'}`
  return stderr.length === 0 ? how : `${how}; stderr: ${stderr}`
}

const parseReply = (line: string): Reply | null => {
  try {
    return JSON.parse(line) as Reply
  } catch {
    return null
  }
}

/**
 * Create a lazy worker client that manages the Cursor SDK child process.
 */
export const createCursorWorker = (
  directory: string,
  nodeBinary: string
): CursorWorker => {
  let currentNodeBinary = nodeBinary
  const state: {
    child: ChildProcess | null
    epoch: number
    next: number
  } = {
    child: null,
    epoch: 0,
    next: 0
  }
  const pending = new Map<
    number,
    {
      child: ChildProcess
      resolve: (value: unknown) => void
      reject: (reason: unknown) => void
      event?: (reply: Reply) => void
    }
  >()

  const stopping = new WeakSet<ChildProcess>()

  const start = (): ChildProcess => {
    if (state.child !== null) return state.child
    const path = workerPath(directory)
    mkdirSync(sdkDirectory(directory), { recursive: true })
    if (!existsSync(path) || readFileSync(path, 'utf8') !== workerScript)
      writeFileSync(path, workerScript)
    const env = workerEnvironment()
    const { version, entry } = resolveInstalledSdk(directory)
    const child = spawn(currentNodeBinary, [path, entry, version], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    state.child = child
    state.epoch++
    // A spawn that fails (ENOENT, EAGAIN, EMFILE) emits `error` and may never
    // emit `exit`; both end this child the same way, and the next call
    // respawns. Under EMFILE the child has no stdio at all.
    const stderr: string[] = []
    const ended = (end: WorkerEnd): void => {
      if (state.child === child) state.child = null
      const output = stderr.join('')
      const explanation = workerEndCause(end, output)
      for (const entry of pending.values()) {
        if (entry.child !== child) continue
        if (end.kind === 'exit' && stopping.has(child)) {
          entry.reject(
            new HyperFailure('cancelled', 'Cursor worker stopped.', {
              provider: 'cursor'
            })
          )
          continue
        }
        const failure = CursorFailure.thrown(
          'provider-unavailable',
          end.kind === 'error'
            ? end.error
            : { status: end.code, signal: end.signal, stderr: output },
          {
            message:
              end.kind === 'error'
                ? end.error.message
                : `Cursor worker process exited unexpectedly: ${explanation}`
          }
        )
        // Preserve the local diagnostic used by the provider's service logs.
        entry.reject(
          new HyperFailure(failure.kind, failure.message, {
            ...failure,
            cause:
              end.kind === 'error' && end.error.cause !== undefined
                ? end.error
                : explanation
          })
        )
      }
    }
    child.once('exit', () => {
      if (state.child === child) state.child = null
    })
    child.once('close', (code, signal) => ended({ kind: 'exit', code, signal }))
    child.on('error', error => ended({ kind: 'error', error }))
    child.stdin?.on('error', () => undefined)
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => stderr.push(chunk))
    if (child.stdout == null) return child
    const lines = createWorkerFraming(line => {
      const reply = parseReply(line)
      if (reply === null) return
      const entry = pending.get(reply.id)
      if (entry === undefined) return
      if (reply.event !== undefined) {
        entry.event?.(reply)
        return
      }
      if (reply.error !== undefined)
        entry.reject(CursorFailure.thrown('other', reply.error))
      else entry.resolve(reply.value)
    })
    let readFailed = false
    const read = (consume: () => void): void => {
      if (readFailed) return
      try {
        consume()
      } catch (cause) {
        readFailed = true
        ended({
          kind: 'error',
          error: new Error(
            cause instanceof RangeError
              ? `Cursor worker response exceeded runtime capacity: ${cause.message}`
              : 'Cursor worker response could not be read.',
            { cause }
          )
        })
        child.kill()
      }
    }
    child.stdout.on('data', (chunk: Buffer) => read(() => lines.push(chunk)))
    child.stdout.on('end', () => read(() => lines.end()))
    return child
  }

  const call: CursorWorker['call'] = async (op, args = {}, event, signal) => {
    signal?.throwIfAborted()
    const child = start()
    const id = ++state.next
    return new Promise((resolve, reject) => {
      const cleanup = (): boolean => {
        if (!pending.delete(id)) return false
        signal?.removeEventListener('abort', aborted)
        return true
      }
      const fail = (reason: unknown): void => {
        if (cleanup()) reject(reason)
      }
      const aborted = (): void => {
        if (op === 'limits')
          child.stdin?.write(`${JSON.stringify({ id, op: 'cancel-limits' })}\n`)
        fail(signal?.reason)
      }
      pending.set(id, {
        child,
        resolve: value => {
          if (cleanup()) resolve(value)
        },
        reject: fail,
        ...(event ? { event } : {})
      })
      signal?.addEventListener('abort', aborted, { once: true })
      // A failed spawn can leave stdin absent. Its error event still
      // owns this request and supplies the original failure.
      child.stdin?.write(`${JSON.stringify({ id, op, ...args })}\n`, error => {
        if (error != null)
          fail(CursorFailure.thrown('provider-unavailable', error))
      })
    })
  }

  const stop = async (): Promise<void> => {
    const child = state.child
    if (child === null) return
    stopping.add(child)
    const exited = new Promise<void>(resolve => {
      const done = (): void => {
        child.off('exit', done)
        child.off('error', done)
        resolve()
      }
      child.once('exit', done)
      child.once('error', done)
    })
    await Promise.race([
      call('close').catch(() => undefined),
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000)
        timer.unref()
      })
    ])
    child.stdin?.end()
    await Promise.race([
      exited,
      new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (child.pid !== undefined && child.exitCode === null) child.kill()
          resolve()
        }, 2000)
        timer.unref()
      })
    ])
    if (state.child === child) state.child = null
  }

  return {
    setNodeBinary(value) {
      currentNodeBinary = value
    },
    get isRunning() {
      return state.child !== null
    },
    get generation() {
      return state.epoch
    },
    call,
    stop
  }
}
