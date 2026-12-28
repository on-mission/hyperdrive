import { tryit } from 'radash'
import { z } from 'zod'
import {
  type JsonValue,
  jsonValueSchema,
  parseJsonText
} from '../../events/json.js'
import { HyperFailure } from '../../failure.js'
import { CodexFailure } from './failure.js'
import { encodeFrame } from './frame.js'
import {
  type CodexDecisionReply,
  type CodexFrame,
  type CodexMethod,
  type CodexParams,
  type CodexRequestId,
  type CodexResult,
  codexFrameSchema,
  codexResultSchemas,
  type OutboundFrame,
  type ServerReply,
  type ServerRequestFrame,
  unreadableResult
} from './protocol.js'

type Pending = {
  method: CodexMethod
  reject: (error: HyperFailure) => void
  settle: (result: JsonValue) => void
}

export const methodNotFound = Symbol('codex.method-not-found')
export const serverRequestHandled = Symbol('codex.server-request-handled')

/**
 * How a server request handler answers. It either returns the reply, or
 * `methodNotFound` for the not-found error, or it answers early through
 * the `reply` callback it was given and returns `serverRequestHandled`.
 * Only the user's approval decision goes through `reply`; every other
 * reply is returned. Once `reply` has written, whatever the handler
 * returns or throws writes nothing more, and a second `reply` throws.
 */
export type ServerRequestAnswer =
  | ServerReply
  | typeof methodNotFound
  | typeof serverRequestHandled

/** Answers a server request early with the user's approval decision. */
export type DecisionReplier = (answer: CodexDecisionReply) => void

export type Connection = {
  recoverySnapshot: () => {
    nextId: number
    requests: readonly { id: number; method: CodexMethod }[]
    serverRequests: readonly ServerRequestFrame[]
  }
  fail: (error: HyperFailure) => void
  failed: () => boolean
  notify: (method: 'initialized') => void
  onFrame: (handler: (frame: CodexFrame, raw: JsonValue) => void) => void
  onNotification: (
    method: string,
    handler: (params: JsonValue | undefined) => void
  ) => () => void
  onOutbound: (handler: (id: number, method: CodexMethod) => void) => void
  onServerRequest: (
    handler: (
      request: ServerRequestFrame,
      reply: DecisionReplier
    ) => Promise<ServerRequestAnswer>
  ) => void
  receive: (line: string) => void
  request: <Method extends CodexMethod>(
    method: Method,
    params: CodexParams[Method]
  ) => Promise<CodexResult[Method]>
}

const failure = (message: string, cause?: unknown): HyperFailure =>
  CodexFailure.thrown('provider-unavailable', message, cause)

const unreadFrame = 'Codex sent a response that could not be read.'

/**
 * The cause of a frame Codex sent that could not be read: the line,
 * its prefix and why it was refused.
 */
export const unreadableFrameSchema = z.object({
  line: z.string(),
  parseError: z.string()
})

const unreadableFrame = (
  line: string,
  cause: Error | undefined
): z.infer<typeof unreadableFrameSchema> => ({
  line,
  parseError: cause === undefined ? 'unknown' : cause.message
})

const readFrame = (
  line: string
):
  | { ok: true; frame: CodexFrame; raw: JsonValue }
  | { ok: false; cause?: Error } => {
  const [parseError, json] = tryit(() => parseJsonText(line))()
  if (parseError !== undefined) return { ok: false, cause: parseError }
  const raw = jsonValueSchema.safeParse(json)
  if (!raw.success) return { ok: false, cause: raw.error }
  const frame = codexFrameSchema.safeParse(raw.data)
  if (!frame.success) return { ok: false, cause: frame.error }
  return { ok: true, frame: frame.data, raw: raw.data }
}

export const createConnection = (input: {
  send: (frame: string) => void
  onFail?: (error: HyperFailure) => void
  nextId?: number
}): Connection => {
  if (
    input.nextId !== undefined &&
    (!Number.isSafeInteger(input.nextId) || input.nextId < 1)
  )
    throw failure('Codex request state is not valid.')
  const pending = new Map<string, Pending>()
  const serverRequests = new Map<string, ServerRequestFrame>()
  const notifications = new Map<
    string,
    Set<(params: JsonValue | undefined) => void>
  >()
  const state: {
    nextId: number
    failed: HyperFailure | null
    frameHandler: ((frame: CodexFrame, raw: JsonValue) => void) | undefined
    outboundHandler: ((id: number, method: CodexMethod) => void) | undefined
    serverRequestHandler:
      | ((
          request: ServerRequestFrame,
          reply: DecisionReplier
        ) => Promise<ServerRequestAnswer>)
      | undefined
  } = {
    nextId: input.nextId ?? 1,
    failed: null,
    frameHandler: undefined,
    outboundHandler: undefined,
    serverRequestHandler: undefined
  }

  const sendFrame = (value: OutboundFrame): void => {
    if (state.failed !== null) throw state.failed
    input.send(encodeFrame(value))
  }

  const fail = (error: HyperFailure): void => {
    if (state.failed !== null) return
    state.failed = error
    input.onFail?.(error)
    for (const request of pending.values()) {
      request.reject(error)
    }
    pending.clear()
    serverRequests.clear()
  }

  const rejectRequest = (id: string, error: HyperFailure): void => {
    const request = pending.get(id)
    if (request === undefined) return
    pending.delete(id)
    request.reject(error)
  }

  const takePending = (id: CodexRequestId): Pending | undefined => {
    const key = String(id)
    const request = pending.get(key)
    if (request === undefined) return undefined
    pending.delete(key)
    return request
  }

  // A send that throws breaks the connection: the frame may be half written.
  const sendOrFail = (frame: OutboundFrame): void => {
    try {
      sendFrame(frame)
    } catch (error) {
      fail(
        error instanceof HyperFailure
          ? error
          : failure('Codex could not be sent a request.', error)
      )
    }
  }

  const replyNotFound = (id: CodexRequestId, method: string): void => {
    sendOrFail({
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    })
  }

  const answer = (request: ServerRequestFrame): void => {
    const handler = state.serverRequestHandler
    if (handler === undefined) {
      replyNotFound(request.id, request.method)
      return
    }
    const replyState = { replied: false }
    serverRequests.set(String(request.id), request)
    const reply: DecisionReplier = result => {
      if (replyState.replied) throw failure('Codex request was answered twice.')
      try {
        sendFrame({ id: request.id, result })
      } catch (error) {
        const problem =
          error instanceof HyperFailure
            ? error
            : failure('Codex could not be sent a reply.', error)
        fail(problem)
        throw problem
      }
      replyState.replied = true
      serverRequests.delete(String(request.id))
    }
    void tryit(handler)(request, reply).then(([error, result]) => {
      if (replyState.replied || result === serverRequestHandled) return
      serverRequests.delete(String(request.id))
      if (error !== undefined) {
        const message =
          error.message.length > 0
            ? error.message
            : 'Codex could not be answered.'
        sendOrFail({ id: request.id, error: { code: -32000, message } })
        return
      }
      if (result === methodNotFound) {
        replyNotFound(request.id, request.method)
        return
      }
      sendOrFail({ id: request.id, result })
    })
  }

  const accept = (line: string): void => {
    if (state.failed !== null) return
    if (line.trim().length === 0) return
    const read = readFrame(line)
    if (!read.ok) {
      fail(failure(unreadFrame, unreadableFrame(line, read.cause)))
      return
    }
    const { frame } = read
    state.frameHandler?.(frame, read.raw)
    switch (frame.kind) {
      case 'request':
        answer(frame)
        return
      case 'notification': {
        const handlers = notifications.get(frame.method)
        if (handlers === undefined) return
        for (const handler of [...handlers]) handler(frame.params)
        return
      }
      case 'error': {
        const raw = read.raw
        const error =
          raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            ? raw['error']
            : undefined
        const mapped = CodexFailure.rpc(
          error ?? { code: frame.code, message: frame.message },
          Date.now()
        )
        takePending(frame.id)?.reject(
          new HyperFailure(mapped.kind, mapped.message, mapped)
        )
        return
      }
      case 'response':
        takePending(frame.id)?.settle(frame.result)
        return
      default: {
        const unhandled: never = frame
        fail(failure(unreadFrame, unhandled))
      }
    }
  }

  return {
    recoverySnapshot: () => ({
      nextId: state.nextId,
      requests: [...pending].map(([id, request]) => ({
        id: Number(id),
        method: request.method
      })),
      serverRequests: [...serverRequests.values()]
    }),
    fail,
    failed: () => state.failed !== null,
    notify: method => {
      try {
        sendFrame({ method })
      } catch (error) {
        const problem =
          error instanceof HyperFailure
            ? error
            : failure('Codex could not be sent a request.', error)
        fail(problem)
        throw problem
      }
    },
    onFrame: handler => {
      state.frameHandler = handler
    },
    onOutbound: handler => {
      state.outboundHandler = handler
    },
    onServerRequest: handler => {
      state.serverRequestHandler = handler
    },
    onNotification: (method, handler) => {
      const handlers = notifications.get(method) ?? new Set()
      handlers.add(handler)
      notifications.set(method, handlers)
      return () => {
        handlers.delete(handler)
      }
    },
    receive: line => {
      try {
        accept(line)
      } catch (error) {
        fail(
          error instanceof HyperFailure ? error : failure(unreadFrame, error)
        )
      }
    },
    request: <Method extends CodexMethod>(
      method: Method,
      params: CodexParams[Method]
    ): Promise<CodexResult[Method]> =>
      new Promise<CodexResult[Method]>((resolve, reject) => {
        if (state.failed !== null) {
          reject(state.failed)
          return
        }
        const id = state.nextId
        state.nextId += 1
        const key = String(id)
        const schema = codexResultSchemas[method]
        pending.set(key, {
          method,
          reject,
          // A result that does not match its method's schema answers only
          // this request. The connection itself is still sound.
          settle: result => {
            const parsed = schema.safeParse(result)
            if (parsed.success) {
              resolve(parsed.data)
              return
            }
            reject(failure(unreadableResult(method), parsed.error))
          }
        })
        try {
          state.outboundHandler?.(id, method)
          sendFrame({ id, method, params })
        } catch (error) {
          rejectRequest(
            key,
            error instanceof HyperFailure
              ? error
              : failure('Codex could not be sent a request.', error)
          )
        }
      })
  }
}
