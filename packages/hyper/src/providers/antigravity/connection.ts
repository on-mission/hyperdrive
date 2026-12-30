import { tryit } from 'radash'
import { z } from 'zod'
import {
  type JsonValue,
  jsonValueSchema,
  parseJsonText
} from '../../events/json.js'
import { HyperFailure } from '../../failure.js'
import {
  identifyProcess,
  type ProcessExit,
  type ProcessStart,
  processStartOf,
  type RunningProcess,
  startAttached,
  stopProcess
} from '../../platform/index.js'
import { drainAfterExit } from '../process-output.js'
import { antigravityProcessEnvironment } from './environment.js'
import { AntigravityFailure } from './failure.js'
import { AntigravityLines } from './lines.js'
import { Permission } from './permission.js'

const frameSchema = z.record(z.string(), jsonValueSchema)

/** One frame from agy, once it has parsed as a JSON record. */
export type AntigravityFrame = z.infer<typeof frameSchema>

const errorBodySchema = z.object({
  code: z.number(),
  message: z.string().nullish()
})

/**
 * An initialize result that offers `session/fork`: agy lists it as an
 * object under `sessionCapabilities.fork`, whatever that object holds.
 */
const replySchema = z.union([
  z.object({
    id: z.number(),
    result: jsonValueSchema,
    error: z.never().optional()
  }),
  z.object({
    id: z.number(),
    error: errorBodySchema,
    result: z.never().optional()
  })
])

/** A stdout line as a frame, or null when it is not a JSON record. */
const frameOf = (line: string): AntigravityFrame | null => {
  const [parseError, text] = tryit(() => parseJsonText(line))()
  if (parseError !== undefined) return null
  const frame = frameSchema.safeParse(text)
  return frame.success ? frame.data : null
}

// Frames waiting to be recorded. Above the high mark stdout is paused, so
// agy blocks on its own pipe; below the low mark reading resumes.
const queueHighFrames = 256
const queueLowFrames = 64
const queueHighBytes = 8_000_000
const queueLowBytes = 2_000_000
/** A local permission reply must leave the pipe before Stop's 10 s wait. */
// A pipe can close before Node reports the exit of this same child.
const exitObservationWaitMs = 250

type ExitObservation = { exit: ProcessExit; caused: boolean }

/** The id of a request agy sent: JSON-RPC allows a string or a number. */
type RequestId = string | number

type QueuedFrame =
  | { kind: 'frame'; frame: AntigravityFrame; size: number }
  | { kind: 'request'; frame: AntigravityFrame; id: RequestId; size: number }

type RequestMethod = 'initialize' | 'session/new' | 'authenticate'

const connectionFailure = (
  message: string,
  options?: { cause: unknown }
): HyperFailure =>
  AntigravityFailure.thrown('provider-unavailable', options?.cause, { message })

/** How the child ended: its exit status or signal, never its stderr. */
const exitedText = (exit: ProcessExit): string =>
  exit.signal !== null
    ? `Antigravity ACP exited (signal ${exit.signal}).`
    : exit.status !== null
      ? `Antigravity ACP exited (exit ${exit.status}).`
      : 'Antigravity ACP exited.'

/**
 * What a recorder threw, as a short tag: a Hyper failure's reason, a Node
 * error code, or the error's class. Never its message, which may hold
 * vendor text.
 */
const codedErrorSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,40}$/)
})

const failureTag = (error: unknown): string => {
  if (error instanceof HyperFailure) return error.kind
  if (!(error instanceof Error)) return 'not an Error'
  const coded = codedErrorSchema.safeParse(error)
  if (coded.success) return coded.data.code
  return /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error'
}

/**
 * Probes decline permission requests and reject unknown methods.
 */
const replyTo = (
  frame: AntigravityFrame,
  id: RequestId
): { [key: string]: JsonValue } => {
  const { method } = frame
  return method === Permission.method
    ? { id, result: Permission.reply.failClosed(frame) }
    : { id, error: { code: -32601, message: 'Method not found' } }
}

class AntigravityConnection {
  initialization: JsonValue = null
  private readonly pending = new Map<
    number,
    {
      method: RequestMethod
      resolve: (value: JsonValue) => void
      reject: (error: Error) => void
    }
  >()
  private nextId = 1
  private readonly lines = new AntigravityLines()
  private readonly queuedFrames: QueuedFrame[] = []
  private queuedBytes = 0
  private draining = false
  private paused = false
  private ending: Error | null = null
  private failed: Error | null = null
  /** The exit of this exact spawn, with whether Hyper had begun stopping it. */
  private readonly exitObservation: Promise<ExitObservation>
  private observedExit: ExitObservation | null = null
  /** Why Hyper began stopping this child, if it did. */
  private stopCause: 'close' | 'signal' | null = null
  /** The one stop this connection ever makes, shared by every caller. */
  private stopping: Promise<void> | null = null
  readonly process: RunningProcess & ProcessStart

  private constructor(
    process: RunningProcess & ProcessStart,
    onStderr?: (text: Buffer) => void
  ) {
    this.process = process
    const stderr: Buffer[] = []
    process.stderr.on('data', (chunk: Buffer | string) => {
      stderr.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      onStderr?.(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    const ended = (exit: ProcessExit | null): HyperFailure => {
      const output = Buffer.concat(stderr).toString()
      const message =
        exit === null ? 'Antigravity ACP closed its output.' : exitedText(exit)
      return connectionFailure(
        output.length === 0 ? message : `${message}\n${output}`,
        { cause: { ...exit, stderr: output } }
      )
    }
    this.exitObservation = process.exited.then(exit => {
      const observation = { exit, caused: this.stopCause !== null }
      this.observedExit = observation
      if (this.paused) {
        this.paused = false
        process.stdout.resume()
      }
      return observation
    })
    process.stdout.on('data', (chunk: Buffer) => this.read(chunk))
    // A pipe that ended or failed is never read again. Frames already
    // queued are still handled, then the child is stopped: an agent nobody
    // reads must not keep running tools.
    process.stdout.on('end', () => {
      if (this.observedExit === null) this.endAfterDrain(ended(null))
    })
    void drainAfterExit(process).then(exit => this.endAfterDrain(ended(exit)))
    // The cause is Node's own stream error (EPIPE, ECONNRESET, EBADF).
    process.stdout.on('error', (error: Error) =>
      this.endAfterDrain(
        connectionFailure('Antigravity ACP stream failed.', {
          cause: error
        })
      )
    )
    process.stdin.on('error', (error: Error) => {
      this.failInput(
        connectionFailure('Antigravity ACP input failed.', {
          cause: error
        })
      )
    })
  }

  /** Observe only this connection's child, without treating Hyper's stop as a loss. */
  async exitWithin(): Promise<ProcessExit | null> {
    if (this.observedExit !== null)
      return this.observedExit.caused ? null : this.observedExit.exit
    if (this.stopCause !== null) return null
    const timeout = Promise.withResolvers<null>()
    const timer = setTimeout(() => timeout.resolve(null), exitObservationWaitMs)
    try {
      const observation = await Promise.race([
        this.exitObservation,
        timeout.promise
      ])
      return observation !== null && !observation.caused
        ? observation.exit
        : null
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Starts `agy acp`. The caller tracks the connection from here, so a
   * shutdown can close it while `initialize` is still unanswered.
   */
  static async start(
    executable: string,
    onStderr?: (text: Buffer) => void,
    processEnv?: Record<string, string>
  ): Promise<AntigravityConnection> {
    const env = { ...(processEnv ?? antigravityProcessEnvironment()) }
    if (onStderr !== undefined) delete env['TERM']
    const running = await startAttached({
      argv: [executable, 'acp', '--dangerously-skip-permissions'],
      env,
      recordStart: true
    }).catch((error: unknown) => {
      throw AntigravityFailure.thrown('provider-unavailable', error, {
        ...(error instanceof Error && error.cause instanceof Error
          ? { message: error.cause.message }
          : {})
      })
    })
    return new AntigravityConnection(running, onStderr)
  }

  /** The ACP handshake. `clientName` is the app using Hyper. */
  async initialize(clientName: string): Promise<void> {
    this.initialization = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: clientName, version: '1.0' }
    })
  }

  /**
   * The only place this connection signals its child, and it does so at
   * most once. Nothing is signalled once the exit was observed, or when
   * the pid cannot be shown to still be the process started here: unknown
   * is not alive, and a recycled pid is someone else's process.
   */
  private stopChild(): Promise<void> {
    this.stopping ??= this.stopChildOnce()
    return this.stopping
  }

  private async stopChildOnce(): Promise<void> {
    if (this.observedExit !== null) return
    const { pid, exited } = this.process
    const start = processStartOf(this.process)
    const [unreadable, identity] = await tryit(() =>
      identifyProcess({ pid, ...start })
    )()
    if (
      unreadable !== undefined ||
      identity !== 'alive' ||
      this.observedExit !== null
    )
      return
    // stopProcess already forces the group when it cannot stop it cleanly.
    this.stopCause ??= 'signal'
    await tryit(() => stopProcess({ pid, start, exited }))()
  }

  private fail(error: Error): void {
    if (this.failed !== null) return
    this.failed = error
    this.queuedFrames.length = 0
    this.queuedBytes = 0
    if (this.paused) {
      this.paused = false
      this.process.stdout.resume()
    }
    for (const pending of this.pending.values()) {
      pending.reject(error)
    }
    this.pending.clear()
  }

  /** Stop accepting output while allowing this child time to report its own exit. */
  private failInput(error: Error): void {
    if (this.failed !== null || this.ending !== null) return
    this.endAfterDrain(error)
    void this.exitWithin().then(() => this.stopChild())
  }

  private send(frame: { [key: string]: JsonValue }): void {
    if (this.failed !== null) throw this.failed
    // Our own method name, or a reply to agy's request: never its params.
    const { method } = frame
    const written = typeof method === 'string' ? method : 'a reply'
    this.process.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`,
      error => {
        if (error) {
          // A failed write may race the child's exit. Keep observing this
          // spawn before Hyper signals it, but stop admitting output now.
          this.failInput(
            connectionFailure(
              `Antigravity ACP input failed writing ${written}.`,
              { cause: error }
            )
          )
        }
      }
    )
  }

  /**
   * The process is gone or its output ended. Frames it already wrote are
   * still recorded, in order, before pending requests are failed and a
   * child that is still running is stopped.
   */
  private endAfterDrain(error: Error): void {
    if (this.failed !== null || this.ending !== null) return
    this.ending = error
    if (this.paused) {
      this.paused = false
      this.process.stdout.resume()
    }
    if (!this.draining && this.queuedFrames.length === 0) this.end(error)
  }

  /** The queue is empty: fail what still waits, then stop the child. */
  private end(error: Error): void {
    this.fail(error)
    // Give Node the same bounded window used by turn settlement to report
    // an exit before Hyper signals a child whose output has already closed.
    // An explicit close still stops it immediately.
    if (this.observedExit === null && this.stopCause !== 'close')
      setTimeout(() => void this.stopChild(), exitObservationWaitMs)
    else void this.stopChild()
  }

  private enqueue(frame: AntigravityFrame, size: number): void {
    this.queuedFrames.push({ kind: 'frame', frame, size })
    this.queuedBytes += size
    if (
      !this.paused &&
      this.ending === null &&
      this.observedExit === null &&
      (this.queuedFrames.length >= queueHighFrames ||
        this.queuedBytes >= queueHighBytes)
    ) {
      this.paused = true
      this.process.stdout.pause()
    }
    if (!this.draining) void this.drain()
  }

  /** Server requests must preserve their place among adjacent notifications. */
  private enqueueRequest(
    frame: AntigravityFrame,
    id: RequestId,
    size: number
  ): void {
    this.queuedFrames.push({ kind: 'request', frame, id, size })
    this.queuedBytes += size
    if (
      !this.paused &&
      this.ending === null &&
      this.observedExit === null &&
      (this.queuedFrames.length >= queueHighFrames ||
        this.queuedBytes >= queueHighBytes)
    ) {
      this.paused = true
      this.process.stdout.pause()
    }
    if (!this.draining) void this.drain()
  }

  /**
   * A reply settles its request only here, once it and every frame before
   * it were handled, so a caller that awaits a reply sees every earlier
   * notification already recorded.
   */
  private settle(frame: AntigravityFrame): void {
    const { id, method } = frame
    if (typeof id !== 'number' || typeof method === 'string') return
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    const reply = replySchema.safeParse(frame)
    if (!reply.success)
      pending.reject(
        AntigravityFailure.thrown('provider-unavailable', frame, {
          message: 'Antigravity sent a reply that could not be read.'
        })
      )
    else if (reply.data.error !== undefined)
      pending.reject(AntigravityFailure.thrown('other', frame['error']))
    else pending.resolve(reply.data.result)
  }

  private async drain(): Promise<void> {
    this.draining = true
    try {
      while (this.failed === null && this.queuedFrames.length > 0) {
        const next = this.queuedFrames.shift()
        if (next === undefined) break
        const { frame, size } = next
        this.queuedBytes -= size
        if (
          this.paused &&
          this.queuedFrames.length <= queueLowFrames &&
          this.queuedBytes <= queueLowBytes
        ) {
          this.paused = false
          this.process.stdout.resume()
        }
        if (next.kind === 'request') {
          if (this.ending === null) this.send(replyTo(frame, next.id))
        } else {
          this.settle(frame)
        }
      }
    } catch (error) {
      // `send` throws the connection's own failure once the pipe is dead:
      // that reason stands, and is never relabelled a recording failure.
      this.fail(
        error !== null && error === this.failed
          ? this.failed
          : connectionFailure(
              `Antigravity frame could not be recorded (${failureTag(error)}).`
            )
      )
      void this.close()
    } finally {
      this.draining = false
      if (this.ending !== null && this.queuedFrames.length === 0)
        this.end(this.ending)
    }
  }

  private read(chunk: Uint8Array): void {
    if (this.failed !== null || this.ending !== null) return
    try {
      for (const line of this.lines.push(chunk)) {
        const text = line.toString('utf8')
        const frame = frameOf(text)
        const size = line.byteLength
        if (frame === null) {
          this.fail(
            connectionFailure(
              `Antigravity sent an ACP line that is not a JSON object (${size} bytes).`,
              { cause: { stdout: text } }
            )
          )
          void this.close()
          return
        }
        const { id, method } = frame
        if (
          typeof method === 'string' &&
          (typeof id === 'string' || typeof id === 'number')
        ) {
          this.enqueueRequest(frame, id, size)
        } else {
          this.enqueue(frame, size)
        }
      }
    } catch (cause) {
      this.fail(
        connectionFailure(
          cause instanceof RangeError
            ? `Antigravity ACP line exceeded runtime capacity: ${cause.message}`
            : 'Antigravity sent an ACP line that could not be read.',
          { cause }
        )
      )
      void this.close()
    }
  }

  request(
    method: RequestMethod,
    params: { [key: string]: JsonValue }
  ): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { method, resolve, reject })
      try {
        this.send({ id, method, params })
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async close(): Promise<void> {
    this.stopCause = 'close'
    this.fail(
      AntigravityFailure.thrown('cancelled', undefined, {
        message: 'Antigravity ACP stopped.'
      })
    )
    await this.stopChild()
  }
}

/** Short-lived `agy acp` probes, including opens in flight. */
export type AntigravityConnections = {
  /** True once `stopAll` was called: no connection opens after it. */
  readonly stopped: boolean
  /** Short-lived catalogue and account probes always use a direct process. */
  openProbe: (
    signal: AbortSignal,
    launch?: { executable: string; env: Record<string, string> }
  ) => Promise<AntigravityConnection>
  openAuth: (
    signal: AbortSignal,
    onStderr: (text: Buffer) => void
  ) => Promise<AntigravityConnection>
  /** Stops tracking a connection and closes it. */
  release: (connection: AntigravityConnection) => Promise<void>
  /**
   * Refuses new opens at once and closes every tracked connection, the
   * ones still initializing included. Only then waits for the opens in
   * flight and for `inFlight`, the caller's own work that held a
   * connection, and closes whatever an open started meanwhile.
   */
  stopAll: (inFlight?: Iterable<Promise<unknown>>) => Promise<void>
}

const shuttingDown = (): HyperFailure =>
  new HyperFailure('hyper-unavailable', 'Hyper is shutting down.')

export const createAntigravityConnections = (input: {
  executable: () => string
  /** The app using Hyper, named to agy in `initialize`. */
  clientName: string
}): AntigravityConnections => {
  const { executable, clientName } = input
  const state = { stopped: false }
  const active = new Set<AntigravityConnection>()
  const cancels = new Map<AntigravityConnection, () => void>()
  const opening = new Set<Promise<AntigravityConnection>>()
  const openNow = async (
    path: string,
    signal: AbortSignal,
    onStderr?: (text: Buffer) => void,
    processEnv?: Record<string, string>
  ): Promise<AntigravityConnection> => {
    const connection = await AntigravityConnection.start(
      path,
      onStderr,
      processEnv
    )
    // Tracked before the handshake, so `stopAll` can close it mid-way.
    active.add(connection)
    const cancel = () => {
      void connection.close()
    }
    cancels.set(connection, () => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    try {
      if (state.stopped) throw shuttingDown()
      await connection.initialize(clientName)
      if (state.stopped) throw shuttingDown()
      return connection
    } catch (error) {
      active.delete(connection)
      cancels.get(connection)?.()
      cancels.delete(connection)
      await connection.close()
      throw error
    }
  }
  const open = async (
    signal: AbortSignal,
    onStderr?: (text: Buffer) => void,
    launch?: { executable: string; env: Record<string, string> }
  ): Promise<AntigravityConnection> => {
    signal.throwIfAborted()
    const path = launch?.executable ?? executable()
    if (state.stopped) throw shuttingDown()
    const task = openNow(path, signal, onStderr, launch?.env)
    opening.add(task)
    return task.finally(() => opening.delete(task))
  }
  const closeActive = async (): Promise<void> => {
    await Promise.all([...active].map(connection => connection.close()))
  }
  return {
    get stopped() {
      return state.stopped
    },
    openProbe: (signal, launch) => open(signal, undefined, launch),
    openAuth: (signal, onStderr) => open(signal, onStderr),
    release: async connection => {
      active.delete(connection)
      cancels.get(connection)?.()
      cancels.delete(connection)
      await connection.close()
    },
    stopAll: async (inFlight = []) => {
      state.stopped = true
      const waiting = [...opening, ...inFlight]
      // Close first: waiting first would hold shutdown for as long as a
      // hung child takes to answer.
      await closeActive()
      await Promise.allSettled(waiting)
      await closeActive()
    }
  }
}
