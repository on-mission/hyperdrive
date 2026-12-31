import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { isAbsolute, relative, resolve } from 'node:path'
import { tryit } from 'radash'
import type { z } from 'zod'
import {
  type ConversationPart,
  conversationPartSchema
} from '../conversation/turns.js'
import { createId, identifierSchema } from '../events/id.js'
import {
  type JsonValue,
  jsonValueSchema,
  parseJsonText
} from '../events/json.js'
import { rawEntrySchema } from '../events/schema.js'
import type { ActiveFrom, SequencePosition } from '../events/sequence.js'
import type { HistoryVersion } from '../events/values.js'
import { failureFromFields, HyperFailure, unreachable } from '../failure.js'
import type { SessionManager } from '../manager/index.js'
import type { SubscribeInput } from '../manager/types.js'

type ReadResult = Awaited<ReturnType<SessionManager['read']>>

import { resolveDataFolder } from '../platform/data-folder.js'
import { identifyProcess, isErrno } from '../platform/index.js'
import { Catalogue } from '../providers/catalogue.js'
import type { SignInLink } from '../providers/index.js'
import { appendInstallOutput } from '../providers/install-snapshot.js'
import type {
  InstallEvent,
  InstallResult,
  InstallStart
} from '../providers/setup.js'

/** A session manager reached from another process. */
export type ServedSessionManager = Omit<
  SessionManager,
  'detach' | 'startSignIn' | 'close' | 'dataDirectory'
> & {
  startSignIn(
    input: Parameters<SessionManager['startSignIn']>[0]
  ): Promise<SignInLink>
}

import {
  type StartSessionInput,
  type SubscriberDrop,
  startFields
} from '../events/session-types.js'
import { readEndpointFile } from './file.js'
import {
  answerApprovalWithContentSchema,
  forkSessionWithoutHistorySchema,
  type InstallFrame,
  installFrameSchema,
  type ServeRequest,
  serveFailureSchema,
  serveResponseSchemas,
  serveSuccessSchema,
  streamDropSchema,
  streamEndSchema,
  streamFailureSchema,
  streamPositionSchema,
  unreadableRequest
} from './wire.js'

type Reply = {
  status: number
  text: string
}

const asTransport = (error: Error): HyperFailure => {
  if (
    isErrno(error, 'ECONNREFUSED') ||
    isErrno(error, 'ECONNRESET') ||
    isErrno(error, 'EPIPE')
  ) {
    return new HyperFailure(
      'hyper-unavailable',
      'The session manager is not running.',
      { cause: error }
    )
  }
  return new HyperFailure(
    'hyper-unavailable',
    'The session manager could not be reached.',
    { cause: error }
  )
}

type ParsedJson = { ok: true; json: JsonValue } | { ok: false }

const parseJson = (text: string): ParsedJson => {
  const [error, value] = tryit(() => parseJsonText(text))()
  if (error !== undefined) return { ok: false }
  const parsed = jsonValueSchema.safeParse(value)
  return parsed.success ? { ok: true, json: parsed.data } : { ok: false }
}

const unreadableStreamEntry = (
  sessionId: string,
  value: JsonValue,
  issues: readonly { path: readonly PropertyKey[]; message: string }[]
) => {
  const fields =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value
      : {}
  const id = identifierSchema.safeParse(fields['id'])
  const at = fields['at']
  const entry = rawEntrySchema.parse({
    formatVersion: 1,
    id: id.success ? id.data : createId(),
    sessionId,
    at: typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 ? at : 0,
    type: 'raw',
    label: 'served-entry',
    issue: issues
      .map(
        issue =>
          `${issue.path.map(String).join('.') || 'entry'}: ${issue.message}`
      )
      .join('; '),
    frame: value
  })
  return { entry, serverId: id.success ? id.data : undefined }
}

const failureFrom = (text: string, status: number): HyperFailure => {
  const parsed = parseJson(text)
  if (parsed.ok) {
    const failure = serveFailureSchema.safeParse(parsed.json)
    if (failure.success) {
      return failureFromFields(failure.data.failure)
    }
  }
  if (status === 401) {
    return new HyperFailure(
      'unauthorized',
      'The request did not include a valid token.'
    )
  }
  return new HyperFailure(
    'hyper-unavailable',
    'The session manager sent a response that could not be read.'
  )
}

const parseValue = <Schema extends z.ZodType>(
  reply: Reply,
  schema: Schema
): z.infer<Schema> => {
  const parsed = parseJson(reply.text)
  if (!parsed.ok) throw failureFrom(reply.text, reply.status)
  const failure = serveFailureSchema.safeParse(parsed.json)
  if (failure.success) {
    throw failureFromFields(failure.data.failure)
  }
  if (reply.status !== 200) throw failureFrom(reply.text, reply.status)
  const success = serveSuccessSchema(jsonValueSchema).safeParse(parsed.json)
  if (!success.success) throw failureFrom(reply.text, reply.status)
  const value = schema.safeParse(success.data.value)
  if (!value.success) throw failureFrom(reply.text, reply.status)
  return value.data
}

const tokenPath = (root: string, tokenFile: string): string => {
  const file = resolve(tokenFile)
  const fromRoot = relative(root, file)
  if (
    fromRoot.length === 0 ||
    fromRoot.startsWith('..') ||
    isAbsolute(fromRoot)
  ) {
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager endpoint could not be read.'
    )
  }
  return file
}

const readToken = async (filePath: string): Promise<string> => {
  const [error, token] = await tryit(() => readFile(filePath, 'utf8'))()
  if (error !== undefined || token === undefined || token.length === 0) {
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager endpoint could not be read.',
      { cause: error }
    )
  }
  if (/[\r\n\s]/u.test(token)) {
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager endpoint could not be read.'
    )
  }
  return token
}

const loadEndpoint = async (
  dataDirectory: string
): Promise<{ port: number; token: string }> => {
  const root = resolveDataFolder(dataDirectory)
  const read = await readEndpointFile(root)
  if (read.status === 'missing') {
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager is not running.'
    )
  }
  if (read.status === 'invalid') {
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager endpoint could not be read.',
      { cause: read.cause }
    )
  }
  const { endpoint } = read
  const identity = await identifyProcess(endpoint)
  switch (identity) {
    case 'alive':
      break
    case 'dead':
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager is not running.'
      )
    case 'unknown':
      throw new HyperFailure(
        'hyper-unavailable',
        'Could not check whether the session manager is still running.'
      )
    default:
      return unreachable(identity)
  }
  const token = await readToken(tokenPath(root, endpoint.tokenFile))
  return { port: endpoint.port, token }
}

type Stream = {
  stop: () => void
  ready: Promise<void>
}

const openLines = (
  port: number,
  token: string,
  body: ServeRequest,
  onLine: (value: JsonValue) => void | Promise<void>,
  onEnd: (reason: 'protocol' | 'closed') => void
): Stream => {
  const line: {
    stopped: boolean
    settled: boolean
    ended: boolean
    req: ReturnType<typeof request> | null
  } = { stopped: false, settled: false, ended: false, req: null }
  const readyFailure: { reject: (error: Error) => void } = {
    reject: () => undefined
  }
  const stop = (): void => {
    if (line.stopped) return
    line.stopped = true
    if (!line.settled) {
      line.settled = true
      readyFailure.reject(
        new HyperFailure('cancelled', 'The command was cancelled.')
      )
    }
    line.req?.destroy()
  }
  const report = (reason: 'protocol' | 'closed'): void => {
    if (line.stopped || line.ended) return
    line.ended = true
    onEnd(reason)
    stop()
  }
  const payload = JSON.stringify(body)
  const ready = new Promise<void>((resolve, reject) => {
    readyFailure.reject = reject
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/',
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(payload),
          connection: 'close',
          'x-capability-token': token
        }
      },
      response => {
        const status = response.statusCode ?? 0
        if (status !== 200) {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => {
            chunks.push(chunk)
          })
          response.on('end', () => {
            if (line.settled) return
            line.settled = true
            reject(failureFrom(Buffer.concat(chunks).toString('utf8'), status))
          })
          response.on('error', error => {
            if (line.settled) return
            line.settled = true
            reject(asTransport(error))
          })
          return
        }
        line.settled = true
        const queue: string[] = []
        const reader: {
          pending: string
          pumping: boolean
          pumpDone: Promise<void>
        } = { pending: '', pumping: false, pumpDone: Promise.resolve() }
        response.setEncoding('utf8')
        const pump = (): void => {
          if (reader.pumping) return
          reader.pumping = true
          response.pause()
          reader.pumpDone = (async () => {
            try {
              while (!line.stopped) {
                const next = queue.shift()
                if (next === undefined) break
                if (next.length === 0) continue
                const parsed = parseJson(next)
                if (parsed.ok) await onLine(parsed.json)
                else if (
                  body.operation === 'read' ||
                  body.operation === 'readEntries' ||
                  body.operation === 'readEntriesWithBudget' ||
                  body.operation === 'subscribe'
                )
                  await onLine(next)
                else {
                  report('protocol')
                  return
                }
              }
            } finally {
              reader.pumping = false
              if (!line.stopped) response.resume()
            }
          })()
        }
        const reportAfterPump = (): void => {
          void reader.pumpDone.then(() => {
            report('closed')
          })
        }
        response.on('data', (chunk: string) => {
          if (line.stopped) return
          const parts = `${reader.pending}${chunk}`.split('\n')
          reader.pending = parts.pop() ?? ''
          queue.push(...parts)
          pump()
        })
        response.on('end', reportAfterPump)
        response.on('close', reportAfterPump)
        response.on('error', reportAfterPump)
        resolve()
      }
    )
    line.req = req
    req.on('error', error => {
      if (line.stopped) return
      if (!line.settled) {
        line.settled = true
        reject(asTransport(error))
        return
      }
      report('closed')
    })
    req.end(payload)
  })
  return { stop, ready }
}

const post = (
  port: number,
  token: string,
  body: ServeRequest,
  signal?: AbortSignal
): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/',
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(payload),
          connection: 'close',
          'x-capability-token': token
        }
      },
      response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8')
          })
        })
        response.on('error', error => {
          reject(asTransport(error))
        })
      }
    )
    const aborted = () =>
      req.destroy(
        new HyperFailure(
          'cancelled',
          'The command was cancelled.',
          'provider' in body && body.provider !== undefined
            ? { provider: body.provider }
            : {}
        )
      )
    if (signal?.aborted) aborted()
    else signal?.addEventListener('abort', aborted, { once: true })
    req.on('close', () => signal?.removeEventListener('abort', aborted))
    req.on('error', error => {
      reject(error instanceof HyperFailure ? error : asTransport(error))
    })
    req.end(payload)
  })

/** Connects to the manager another process serves for this data folder. */
export const connectSessionManager = async (options: {
  dataDirectory: string
}): Promise<ServedSessionManager> => {
  const endpoint = await loadEndpoint(options.dataDirectory)
  const call = async <Schema extends z.ZodType>(
    body: ServeRequest,
    schema: Schema,
    signal?: AbortSignal
  ): Promise<z.infer<Schema>> =>
    parseValue(await post(endpoint.port, endpoint.token, body, signal), schema)

  const startStream = async (
    body: ServeRequest,
    onLine: (value: JsonValue, stop: () => void) => void | Promise<void>,
    onEnd: (reason: 'protocol' | 'closed') => void,
    signal?: AbortSignal
  ): Promise<() => void> => {
    const handle: { stop: () => void } = { stop: () => undefined }
    const opened = openLines(
      endpoint.port,
      endpoint.token,
      body,
      value =>
        onLine(value, () => {
          handle.stop()
        }),
      onEnd
    )
    handle.stop = opened.stop
    const onAbort = (): void => opened.stop()
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await opened.ready
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    return opened.stop
  }

  const installFrames = (input: {
    provider: string
    signal?: AbortSignal
  }): AsyncIterable<InstallFrame> => {
    return (async function* (): AsyncGenerator<InstallFrame> {
      const queue: InstallFrame[] = []
      const gate: {
        wake: (() => void) | null
        error: Error | null
        closed: boolean
      } = { wake: null, error: null, closed: false }
      const wake = (): void => {
        const pending = gate.wake
        gate.wake = null
        pending?.()
      }
      const stop = await startStream(
        { operation: 'install', provider: input.provider },
        (value, halt) => {
          const parsed = installFrameSchema.safeParse(value)
          if (!parsed.success) {
            gate.error = new HyperFailure(
              'hyper-unavailable',
              'The session manager sent a response that could not be read.'
            )
            gate.closed = true
            halt()
            wake()
            return
          }
          queue.push(parsed.data)
          if (parsed.data.type === 'result') gate.closed = true
          wake()
        },
        reason => {
          if (gate.closed && gate.error === null) {
            wake()
            return
          }
          gate.error =
            reason === 'protocol'
              ? new HyperFailure(
                  'hyper-unavailable',
                  'The session manager sent a response that could not be read.'
                )
              : new HyperFailure(
                  'hyper-unavailable',
                  'The session manager stopped before the install finished.'
                )
          gate.closed = true
          wake()
        }
      )
      try {
        const pull = async (): Promise<InstallFrame | null> => {
          const next = queue.shift()
          if (next !== undefined) return next
          if (gate.error !== null) throw gate.error
          if (gate.closed) return null
          await new Promise<void>(resolve => {
            gate.wake = resolve
          })
          return pull()
        }
        const draining = { go: true }
        while (draining.go) {
          const frame = await pull()
          if (frame === null) {
            draining.go = false
          } else {
            yield frame
            if (frame.type === 'result') draining.go = false
          }
        }
      } finally {
        stop()
      }
    })()
  }

  const goalCall = (
    operation: 'pauseGoal' | 'resumeGoal' | 'clearGoal',
    input: { sessionId: string; commandId?: string }
  ) =>
    call(
      {
        operation,
        sessionId: input.sessionId,
        ...(input.commandId === undefined ? {} : { commandId: input.commandId })
      },
      serveResponseSchemas[operation]
    )

  const manager: ServedSessionManager = {
    async checkForUpdate(input) {
      return call(
        { operation: 'checkForUpdate', provider: input.provider },
        serveResponseSchemas.checkForUpdate,
        input.signal
      )
    },
    async status(input) {
      return call(
        { operation: 'status', provider: input.provider },
        serveResponseSchemas.status,
        input.signal
      )
    },
    async startSignIn(input) {
      return call(
        {
          operation: 'startSignIn',
          provider: input.provider,
          ...(input.lane === undefined ? {} : { lane: input.lane }),
          ...(input.inputs === undefined ? {} : { inputs: input.inputs })
        },
        serveResponseSchemas.startSignIn,
        input.signal
      )
    },
    async submitSignIn(input) {
      await call(
        {
          operation: 'submitSignIn',
          provider: input.provider,
          inputs: input.inputs
        },
        serveResponseSchemas.submitSignIn,
        input.signal
      )
    },
    async setup(input) {
      return call(
        { operation: 'setup', provider: input.provider },
        serveResponseSchemas.setup,
        input.signal
      )
    },
    async install(input): Promise<InstallStart> {
      if (input.signal?.aborted === true) {
        throw new HyperFailure('cancelled', 'The command was cancelled.')
      }
      const iterator = installFrames(input)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done)
        throw new HyperFailure(
          'invalid-request',
          'The install start frame is missing.'
        )
      if (first.value.type === 'immediate') {
        await iterator.return?.()
        return first.value.result
      }
      if (first.value.type === 'result')
        throw new HyperFailure(
          'invalid-request',
          'The install result preceded its start.'
        )
      if (first.value.type !== 'start')
        throw new HyperFailure(
          'invalid-request',
          'The install start frame is missing.'
        )
      const start = first.value
      type Subscriber = {
        queue: InstallEvent[]
        wake: (() => void) | null
        detached: boolean
        awaitingSnapshot: boolean
      }
      type Snapshot = Extract<InstallEvent, { type: 'snapshot' }>
      const subscribers = new Set<Subscriber>()
      const stream: { done: boolean; snapshot: Snapshot | null } = {
        done: false,
        snapshot: null
      }
      const detach = (subscriber: Subscriber): void => {
        subscriber.detached = true
        subscriber.queue.length = 0
        subscribers.delete(subscriber)
        const wake = subscriber.wake
        subscriber.wake = null
        wake?.()
      }
      const deliver = (subscriber: Subscriber, event: InstallEvent): void => {
        if (subscriber.detached) return
        subscriber.queue.push(event)
        const wake = subscriber.wake
        subscriber.wake = null
        wake?.()
      }
      const publish = (event: InstallEvent): void => {
        for (const subscriber of subscribers) deliver(subscriber, event)
      }
      const updateSnapshot = (event: InstallEvent): void => {
        if (event.type === 'snapshot') {
          stream.snapshot = {
            type: 'snapshot',
            startedAt: event.startedAt,
            output: [...event.output]
          }
          for (const subscriber of subscribers) {
            if (!subscriber.awaitingSnapshot) continue
            subscriber.awaitingSnapshot = false
            deliver(subscriber, stream.snapshot)
          }
          return
        }
        const prior = stream.snapshot
        if (prior === null) {
          throw new HyperFailure(
            'hyper-unavailable',
            'The install snapshot is missing.'
          )
        }
        if (event.type === 'output') {
          stream.snapshot = {
            type: 'snapshot',
            startedAt: prior.startedAt,
            output: appendInstallOutput(prior.output, event.text)
          }
        }
        publish(event)
      }
      const box: {
        settled: boolean
        resolve: (result: InstallResult) => void
        reject: (failure: HyperFailure) => void
      } = {
        settled: false,
        resolve: () => undefined,
        reject: () => undefined
      }
      const result = new Promise<InstallResult>((resolve, reject) => {
        box.resolve = value => {
          if (box.settled) return
          box.settled = true
          resolve(value)
        }
        box.reject = failure => {
          if (box.settled) return
          box.settled = true
          reject(failure)
        }
      })
      void (async () => {
        try {
          for await (const frame of {
            [Symbol.asyncIterator]: () => iterator
          }) {
            if (frame.type === 'immediate')
              throw new HyperFailure(
                'hyper-unavailable',
                'The install result is invalid.'
              )
            if (frame.type === 'result') {
              if (stream.snapshot === null)
                throw new HyperFailure(
                  'hyper-unavailable',
                  'The install snapshot is missing.'
                )
              box.resolve(frame.result)
              break
            }
            if (frame.type !== 'start') updateSnapshot(frame)
          }
        } catch (error) {
          box.reject(
            error instanceof HyperFailure
              ? error
              : new HyperFailure(
                  'hyper-unavailable',
                  `The install stream for run ${start.runId} failed.`,
                  { cause: error }
                )
          )
        } finally {
          // A stream that ends cleanly without a result frame still settles.
          box.reject(
            new HyperFailure(
              'hyper-unavailable',
              `The install stream for run ${start.runId} ended without a result.`
            )
          )
          stream.done = true
          for (const subscriber of subscribers) {
            const wake = subscriber.wake
            subscriber.wake = null
            wake?.()
          }
        }
      })()
      if (input.signal !== undefined) {
        const cancellation: { task: Promise<void> | null } = { task: null }
        const onAbort = (): void => {
          cancellation.task = manager.cancelInstall({
            provider: input.provider,
            runId: start.runId
          })
          void cancellation.task.catch(() => undefined)
        }
        if (input.signal.aborted) onAbort()
        else input.signal.addEventListener('abort', onAbort, { once: true })
        // Both arms, so a rejected result is not re-raised as unhandled.
        const release = (): void =>
          input.signal?.removeEventListener('abort', onAbort)
        void result.then(release, release)
        if (cancellation.task !== null) await cancellation.task
      }
      return {
        outcome: 'started',
        run: {
          runId: start.runId,
          command: start.command,
          result,
          cancel: () =>
            manager.cancelInstall({
              provider: input.provider,
              runId: start.runId
            }),
          events: () => ({
            async *[Symbol.asyncIterator]() {
              const snapshot = stream.snapshot
              const subscriber: Subscriber = {
                queue: snapshot === null ? [] : [snapshot],
                wake: null,
                detached: false,
                awaitingSnapshot: snapshot === null
              }
              subscribers.add(subscriber)
              try {
                while (
                  subscriber.queue.length > 0 ||
                  (!stream.done && !subscriber.detached)
                ) {
                  const event = subscriber.queue.shift()
                  if (event !== undefined) {
                    yield event
                    continue
                  }
                  await new Promise<void>(resolve => {
                    subscriber.wake = resolve
                  })
                  subscriber.wake = null
                }
              } finally {
                detach(subscriber)
              }
            }
          })
        }
      }
    },
    async cancelInstall(input) {
      await call(
        {
          operation: 'cancelInstall',
          provider: input.provider,
          runId: input.runId
        },
        serveResponseSchemas.cancelInstall
      )
    },
    async listCatalogue(input) {
      return call(
        {
          operation: 'listCatalogue',
          provider: input.provider,
          ...(input.refresh === undefined ? {} : { refresh: input.refresh })
        },
        serveResponseSchemas.listCatalogue,
        input.signal
      )
    },
    async usageHistory(input) {
      return call(
        {
          operation: 'usageHistory',
          timeZone: input.timeZone,
          ...(input.since === undefined ? {} : { since: input.since })
        },
        serveResponseSchemas.usageHistory
      )
    },
    async planLimits(input) {
      return call(
        { operation: 'planLimits', provider: input.provider },
        serveResponseSchemas.planLimits,
        input.signal
      )
    },
    async listCommands(input) {
      return call(
        {
          operation: 'listCommands',
          input:
            input.sessionId === undefined
              ? { provider: input.provider, folder: input.folder }
              : { sessionId: input.sessionId }
        },
        serveResponseSchemas.listCommands,
        input.signal
      )
    },
    async readResource(input) {
      return call(
        {
          operation: 'readResource',
          sessionId: input.sessionId,
          server: input.server,
          uri: input.uri
        },
        serveResponseSchemas.readResource,
        input.signal
      )
    },
    async callTool(input) {
      return call(
        {
          operation: 'callTool',
          sessionId: input.sessionId,
          server: input.server,
          tool: input.tool,
          ...(input.arguments === undefined
            ? {}
            : { arguments: input.arguments })
        },
        serveResponseSchemas.callTool,
        input.signal
      )
    },
    async listWork(input) {
      return call(
        { operation: 'listWork', sessionId: input.sessionId },
        serveResponseSchemas.listWork,
        input.signal
      )
    },
    async cancelWork(input) {
      return call(
        {
          operation: 'cancelWork',
          sessionId: input.sessionId,
          workId: input.workId
        },
        serveResponseSchemas.cancelWork,
        input.signal
      )
    },
    async cancelAllWork(input) {
      return call(
        { operation: 'cancelAllWork', sessionId: input.sessionId },
        serveResponseSchemas.cancelAllWork,
        input.signal
      )
    },
    async readWorkOutput(input) {
      return call(
        {
          operation: 'readWorkOutput',
          sessionId: input.sessionId,
          workId: input.workId
        },
        serveResponseSchemas.readWorkOutput,
        input.signal
      )
    },
    async reorderWork(input) {
      return call(
        {
          operation: 'reorderWork',
          sessionId: input.sessionId,
          workIds: [...input.workIds]
        },
        serveResponseSchemas.reorderWork,
        input.signal
      )
    },
    async editWork(input) {
      return call(
        {
          operation: 'editWork',
          sessionId: input.sessionId,
          workId: input.workId,
          text: input.text
        },
        serveResponseSchemas.editWork,
        input.signal
      )
    },
    async startWork(input) {
      return call(
        {
          operation: 'startWork',
          sessionId: input.sessionId,
          workId: input.workId
        },
        serveResponseSchemas.startWork,
        input.signal
      )
    },
    async startSession(input: StartSessionInput) {
      const fields = startFields(input)
      return call(
        { operation: 'startSession', ...fields },
        serveResponseSchemas.startSession
      )
    },
    async changeSelection(input) {
      const selection = await call(
        { operation: 'changeSelection', ...input },
        serveResponseSchemas.changeSelection
      )
      return Catalogue.storedSelection(selection)
    },
    async forkSession(input) {
      const { copyHistory, ...fields } = input
      if (copyHistory !== false)
        return call(
          { operation: 'forkSession', ...fields },
          serveResponseSchemas.forkSession
        )
      const request = {
        ...fields,
        operation: 'forkSessionWithoutHistory' as const
      }
      const [error, result] = await tryit(() =>
        call(request, serveResponseSchemas.forkSessionWithoutHistory)
      )()
      if (error === undefined) return result
      if (
        error instanceof HyperFailure &&
        error.message === unreadableRequest &&
        forkSessionWithoutHistorySchema.safeParse(request).success
      )
        throw new HyperFailure(
          'invalid-request',
          'The session manager runs an older Hyper that cannot fork without copying history. No fork was requested.',
          { sessionId: input.sessionId, cause: error }
        )
      throw error
    },
    async summarizeRange(input) {
      const { signal, ...fields } = input
      return call(
        { operation: 'summarizeRange', ...fields },
        serveResponseSchemas.summarizeRange,
        signal
      )
    },
    async summarize(input) {
      if (typeof input.summarizer === 'function') {
        throw new HyperFailure(
          'invalid-request',
          'A custom summarizer callback cannot be sent over an endpoint.'
        )
      }
      return call(
        {
          operation: 'summarize',
          sessionId: input.sessionId,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId }),
          ...(input.above === undefined
            ? { below: input.below }
            : { above: input.above }),
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          ...(input.instructions === undefined
            ? {}
            : { instructions: input.instructions }),
          ...(input.includeUserMessages === undefined
            ? {}
            : { includeUserMessages: input.includeUserMessages }),
          ...(input.writeTranscriptFile === undefined
            ? {}
            : { writeTranscriptFile: input.writeTranscriptFile }),
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
          ...(input.summarizer === undefined
            ? {}
            : { summarizer: input.summarizer })
        },
        serveResponseSchemas.summarize
      )
    },
    async restoreTo(input) {
      return call(
        {
          operation: 'restoreTo',
          sessionId: input.sessionId,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId }),
          at: input.at,
          ...(input.handoff === undefined ? {} : { handoff: input.handoff })
        },
        serveResponseSchemas.restoreTo
      )
    },
    async setHostTools(input) {
      return call(
        {
          operation: 'setHostTools',
          sessionId: input.sessionId,
          hostTools: [...input.hostTools],
          ...(input.ifBusy === undefined ? {} : { ifBusy: input.ifBusy })
        },
        serveResponseSchemas.setHostTools
      )
    },
    async planSwitch(input) {
      return call(
        { operation: 'planSwitch', ...input },
        serveResponseSchemas.planSwitch
      )
    },
    async handoff(input) {
      return call(
        { operation: 'handoff', ...input },
        serveResponseSchemas.handoff
      )
    },
    async *readTurns(input) {
      const state: {
        item: ConversationPart | null
        wake: (() => void) | null
        consumed: (() => void) | null
        done: boolean
        error: Error | null
        historyVersion: HistoryVersion | undefined
        activeFrom: ActiveFrom | undefined
      } = {
        item: null,
        wake: null,
        consumed: null,
        done: false,
        error: null,
        historyVersion: undefined,
        activeFrom: undefined
      }
      const wake = (): void => {
        state.wake?.()
        state.wake = null
      }
      const { signal, ...request } = input
      const stop = await startStream(
        { operation: 'readTurns', ...request },
        async value => {
          const end = streamEndSchema.safeParse(value)
          const failure = streamFailureSchema.safeParse(value)
          if (end.success || failure.success) {
            state.done = true
            if (end.success) {
              state.historyVersion = end.data.historyVersion
              state.activeFrom = end.data.activeFrom
            }
            if (failure.success)
              state.error = failureFromFields(failure.data.failure)
            wake()
            return
          }
          const part = conversationPartSchema.safeParse(value)
          if (!part.success) {
            state.done = true
            state.error = new HyperFailure(
              'hyper-unavailable',
              'The turn stream could not be read.',
              { cause: part.error }
            )
            wake()
            return
          }
          state.item = part.data
          wake()
          await new Promise<void>(resolve => {
            state.consumed = resolve
          })
        },
        () => {
          if (state.done) return
          state.done = true
          state.error = new HyperFailure(
            'hyper-unavailable',
            'The session manager stopped before the read finished.'
          )
          wake()
        },
        signal
      )
      const abort = (): void => {
        state.error = new HyperFailure('cancelled', 'The reader left.')
        state.done = true
        state.item = null
        state.consumed?.()
        stop()
        wake()
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
      try {
        while (!state.done || state.item !== null) {
          if (state.item === null) {
            await new Promise<void>(resolve => {
              state.wake = resolve
            })
            continue
          }
          const part = state.item
          state.item = null
          yield part
          state.consumed?.()
          state.consumed = null
        }
        if (state.error !== null) throw state.error
        // An older server sends no version: the read is not cacheable.
        return {
          ...(state.historyVersion === undefined
            ? {}
            : { historyVersion: state.historyVersion }),
          ...(state.activeFrom === undefined
            ? {}
            : { activeFrom: state.activeFrom })
        }
      } finally {
        signal?.removeEventListener('abort', abort)
        state.consumed?.()
        stop()
      }
    },
    async readConversation(input) {
      return call(
        { operation: 'readConversation', ...input },
        serveResponseSchemas.readConversation
      )
    },
    async ask({ signal, ...input }) {
      return call(
        { operation: 'ask', ...input },
        serveResponseSchemas.ask,
        signal
      )
    },
    async switchSession({ signal, ...input }) {
      const result = await call(
        { operation: 'switchSession', ...input },
        serveResponseSchemas.switchSession,
        signal
      )
      return {
        ...result,
        selection: Catalogue.storedSelection(result.selection)
      }
    },
    async deleteSession({ signal, ...input }) {
      await call(
        { operation: 'deleteSession', ...input },
        serveResponseSchemas.deleteSession,
        signal
      )
    },
    async send(input) {
      return call({ operation: 'send', ...input }, serveResponseSchemas.send)
    },
    async stop(input) {
      return call(
        {
          operation: 'stop',
          sessionId: input.sessionId,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.stop
      )
    },
    async releaseQueue(input) {
      return call(
        {
          operation: 'releaseQueue',
          sessionId: input.sessionId,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.releaseQueue
      )
    },
    async continueTurn(input) {
      return call(
        {
          operation: 'continueTurn',
          sessionId: input.sessionId,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.continueTurn
      )
    },
    async setGoal(input) {
      return call(
        {
          operation: 'setGoal',
          sessionId: input.sessionId,
          objective: input.objective,
          ...(input.tokenBudget === undefined
            ? {}
            : { tokenBudget: input.tokenBudget }),
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.setGoal
      )
    },
    pauseGoal: input => goalCall('pauseGoal', input),
    resumeGoal: input => goalCall('resumeGoal', input),
    clearGoal: input => goalCall('clearGoal', input),
    async restartAgent(input) {
      return call(
        { operation: 'restartAgent', sessionId: input.sessionId },
        serveResponseSchemas.restartAgent,
        input.signal
      )
    },
    async answerApproval(input) {
      // Every field given goes along, so the manager refuses the same
      // combinations it refuses locally.
      const fields = {
        sessionId: input.sessionId,
        approvalId: input.approvalId,
        ...(input.choiceId === undefined ? {} : { choiceId: input.choiceId }),
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.response === undefined ? {} : { response: input.response }),
        ...(input.commandId === undefined ? {} : { commandId: input.commandId })
      }
      if (input.content === undefined)
        return call(
          { operation: 'answerApproval', ...fields },
          serveResponseSchemas.answerApproval
        )
      const request = {
        operation: 'answerApprovalWithContent' as const,
        ...fields,
        content: input.content
      }
      const [error, result] = await tryit(() =>
        call(request, serveResponseSchemas.answerApprovalWithContent)
      )()
      if (error === undefined) return result
      if (
        error instanceof HyperFailure &&
        error.message === unreadableRequest &&
        answerApprovalWithContentSchema.safeParse(request).success
      )
        throw new HyperFailure(
          'invalid-request',
          'The session manager runs an older Hyper that does not take content with an approval. Nothing was sent.',
          { sessionId: input.sessionId, cause: error }
        )
      throw error
    },
    async declineQuestion(input) {
      return call(
        {
          operation: 'declineQuestion',
          sessionId: input.sessionId,
          questionId: input.questionId,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.declineQuestion
      )
    },
    async compact(input) {
      return call(
        {
          operation: 'compact',
          sessionId: input.sessionId,
          ...(input.instructions === undefined
            ? {}
            : { instructions: input.instructions }),
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.compact
      )
    },
    async answerQuestion(input) {
      return call(
        {
          operation: 'answerQuestion',
          sessionId: input.sessionId,
          questionId: input.questionId,
          answers: input.answers,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId })
        },
        serveResponseSchemas.answerQuestion
      )
    },
    async getSession(input) {
      return call(
        { operation: 'getSession', sessionId: input.sessionId },
        serveResponseSchemas.getSession
      )
    },
    async versionsInUse() {
      return call(
        { operation: 'versionsInUse' },
        serveResponseSchemas.versionsInUse
      )
    },

    async listSessions() {
      return call(
        { operation: 'listSessions' },
        serveResponseSchemas.listSessions
      )
    },
    async leftAtOpen() {
      return call({ operation: 'leftAtOpen' }, serveResponseSchemas.leftAtOpen)
    },
    async read(input, onEntry) {
      const outcome: {
        settled: boolean
        resolve: (result: ReadResult) => void
        reject: (error: Error) => void
      } = { settled: false, resolve: () => undefined, reject: () => undefined }
      const finished = new Promise<ReadResult>((resolve, reject) => {
        outcome.resolve = resolve
        outcome.reject = reject
      })
      const settle = (error: Error | null, result?: ReadResult): void => {
        if (outcome.settled) return
        outcome.settled = true
        if (error === null) outcome.resolve(result!)
        else outcome.reject(error)
      }
      await startStream(
        input.entries === undefined
          ? {
              operation: 'read',
              sessionId: input.sessionId,
              ...(input.after === undefined ? {} : { after: input.after }),
              ...(input.before === undefined ? {} : { before: input.before }),
              ...(input.messages === undefined
                ? {}
                : { messages: input.messages }),
              ...(input.raw === undefined ? {} : { raw: input.raw }),
              ...(input.types === undefined ? {} : { types: [...input.types] })
            }
          : input.after !== undefined
            ? {
                operation: 'readAfterEntries',
                sessionId: input.sessionId,
                after: input.after,
                entries: input.entries,
                ...(input.raw === undefined ? {} : { raw: input.raw }),
                ...(input.types === undefined
                  ? {}
                  : { types: [...input.types] })
              }
            : {
                ...(input.maxDecodeBytes === undefined
                  ? { operation: 'readEntries' }
                  : {
                      operation: 'readEntriesWithBudget',
                      maxDecodeBytes: input.maxDecodeBytes
                    }),
                sessionId: input.sessionId,
                entries: input.entries,
                types: [...input.types],
                ...(input.before === undefined ? {} : { before: input.before }),
                ...(input.raw === undefined ? {} : { raw: input.raw })
              },
        async (value, stop) => {
          if (outcome.settled) return
          const end = streamEndSchema.safeParse(value)
          if (end.success) {
            settle(null, {
              older: end.data.older,
              newer: end.data.newer,
              ...(end.data.ready === undefined
                ? {}
                : { ready: end.data.ready }),
              ...(end.data.epoch === undefined
                ? {}
                : { epoch: end.data.epoch }),
              ...(end.data.through === undefined
                ? {}
                : { through: end.data.through }),
              ...(end.data.reset === undefined
                ? {}
                : { reset: end.data.reset }),
              ...(end.data.historyVersion === undefined
                ? {}
                : { historyVersion: end.data.historyVersion }),
              ...(end.data.activeFrom === undefined
                ? {}
                : { activeFrom: end.data.activeFrom })
            })
            stop()
            return
          }
          const failure = streamFailureSchema.safeParse(value)
          if (failure.success) {
            settle(failureFromFields(failure.data.failure))
            stop()
            return
          }
          const entry = serveResponseSchemas.read.safeParse(value)
          const decoded = entry.success
            ? entry.data
            : unreadableStreamEntry(input.sessionId, value, entry.error.issues)
                .entry
          const [error] = await tryit(async () => onEntry(decoded))()
          if (error === undefined) return
          settle(error)
          stop()
        },
        reason => {
          settle(
            reason === 'protocol'
              ? new HyperFailure(
                  'hyper-unavailable',
                  'The session manager sent a response that could not be read.'
                )
              : new HyperFailure(
                  'hyper-unavailable',
                  'The session manager stopped before the read finished.'
                )
          )
        }
      )
      return await finished
    },
    async subscribe(input: SubscribeInput, listener) {
      const cursor: { lastEventId: string | null; dropped: boolean } = {
        lastEventId:
          typeof input.after === 'string' && input.after !== 'end'
            ? input.after
            : null,
        dropped: false
      }
      const fail = (
        reason: SubscriberDrop['reason'],
        lastEventId: string | null,
        lastCursor?: SubscriberDrop['lastCursor']
      ): void => {
        if (cursor.dropped) return
        cursor.dropped = true
        try {
          input.onDrop?.({
            reason,
            lastEventId,
            ...(lastCursor === undefined ? {} : { lastCursor })
          })
        } catch {}
      }
      const sequenced =
        input.after === 'end' ||
        (input.after !== null && typeof input.after === 'object')
      const position = Promise.withResolvers<SequencePosition | undefined>()
      let lastCursor: SubscriberDrop['lastCursor'] = sequenced
        ? null
        : undefined
      let epoch: string | undefined
      const stop = await startStream(
        {
          operation: 'subscribe',
          sessionId: input.sessionId,
          after: input.after,
          ...(input.raw === undefined ? {} : { raw: input.raw }),
          ...(input.types === undefined ? {} : { types: [...input.types] })
        },
        async (value, stop) => {
          if (cursor.dropped) return
          const admitted = streamPositionSchema.safeParse(value)
          if (admitted.success) {
            const { stream: _, ...result } = admitted.data
            epoch = result.epoch
            position.resolve(result)
            const [error] = await tryit(async () =>
              input.onPosition?.(result)
            )()
            if (error !== undefined) {
              fail('listener-failed', cursor.lastEventId, lastCursor)
              stop()
              return
            }
            if (result.reset) {
              cursor.dropped = true
              stop()
            }
            return
          }
          const drop = streamDropSchema.safeParse(value)
          if (drop.success) {
            position.resolve(undefined)
            fail(
              drop.data.reason,
              drop.data.lastEventId ?? cursor.lastEventId,
              drop.data.lastCursor
            )
            stop()
            return
          }
          const parsed = serveResponseSchemas.subscribe.safeParse(value)
          const decoded = parsed.success
            ? { entry: parsed.data, serverId: parsed.data.id }
            : unreadableStreamEntry(input.sessionId, value, parsed.error.issues)
          const [error] = await tryit(async () => listener(decoded.entry))()
          if (error !== undefined) {
            position.resolve(undefined)
            fail('listener-failed', cursor.lastEventId, lastCursor)
            stop()
            return
          }
          if (decoded.serverId !== undefined)
            cursor.lastEventId = decoded.serverId
          if (
            epoch !== undefined &&
            'seq' in decoded.entry &&
            decoded.entry.seq !== undefined
          )
            lastCursor = { epoch, seq: decoded.entry.seq }
        },
        reason => {
          position.resolve(undefined)
          fail(reason, cursor.lastEventId, lastCursor)
        }
      )
      return sequenced ? Object.assign(stop, await position.promise) : stop
    },
    async stopEverything({ signal } = {}) {
      await call(
        { operation: 'stopEverything' },
        serveResponseSchemas.stopEverything,
        signal
      )
    }
  }
  return manager
}
