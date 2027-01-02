import { timingSafeEqual } from 'node:crypto'
import { rm } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { omit, tryit } from 'radash'
import type { z } from 'zod'
import { summaryPointOf } from '../conversation/summarize.js'
import type { ConversationPart } from '../conversation/turns.js'
import { parseJsonText } from '../events/json.js'
import type { PublicEntry } from '../events/schema.js'
import type { SequencePosition } from '../events/sequence.js'
import { type SubscriberDrop, startFields } from '../events/session-types.js'
import {
  describeFailure,
  type FailureKind,
  failureFields,
  HyperFailure,
  type HyperFailureFields,
  unreachable
} from '../failure.js'
import type { SessionManager } from '../manager/index.js'
import type { Diagnostic } from '../manager/public.js'
import { dataFolder } from '../platform/data-folder.js'
import { writeAtomic } from '../platform/file-io.js'
import {
  createTokenFile,
  hostProcessStartShape,
  identifyProcess,
  processStartHost,
  readProcessStart
} from '../platform/index.js'
import type { InstallEvent } from '../providers/setup.js'
import { readEndpointFile } from './file.js'
import { alreadyRunning, recordOfAnotherShape } from './owner-errors.js'
import type { InstallFrame } from './wire.js'
import {
  type ServeFailureBody,
  type ServeOperation,
  type ServeResponseMap,
  serveRequestSchema,
  serveResponseSchemas,
  type streamDropSchema,
  type streamEndSchema,
  type streamFailureSchema,
  type streamPositionSchema,
  unreadableRequest
} from './wire.js'

/** A running server. `close()` stops serving. */
export type ServedManager = {
  port: number
  endpointFile: string
  close: () => Promise<void>
}

const statusFor = (kind: FailureKind): number => {
  switch (kind) {
    case 'unauthorized':
    case 'signed-out':
      return 401
    case 'invalid-request':
    case 'cancelled':
      return 400
    case 'session-not-found':
      return 404
    case 'already-running':
    case 'conversation-missing':
      return 409
    case 'limit-reached':
      return 429
    case 'unsupported-by-provider':
      return 501
    case 'not-installed':
    case 'version-too-old':
    case 'provider-unavailable':
    case 'hyper-unavailable':
      return 503
    case 'model-unavailable':
    case 'context-too-long':
    case 'sequence-capacity':
      return 422
    case 'other':
      return 500
    default:
      return unreachable(kind)
  }
}

const unfinished = 'The session manager could not finish that request.'

type Report = (diagnostic: Diagnostic) => void

/** What a failed request was, as far as it was read. */
type RequestSeen = {
  operation: string | null
  sessionId: string | null
}

// An internal failure, or one that is not a HyperFailure, is a defect the
// caller cannot act on, so the process that serves is told in one line.
// Expected failures go to the caller only.
const reportInternal = (
  error: Error,
  seen: RequestSeen,
  report: Report | undefined
): void => {
  if (report === undefined) return
  if (error instanceof HyperFailure && error.kind !== 'other') return
  const detail = describeFailure(error)
  const sessionId =
    (error instanceof HyperFailure ? error.sessionId : undefined) ??
    seen.sessionId ??
    undefined
  const provider = error instanceof HyperFailure ? error.provider : undefined
  const message = `hyper serve: op=${seen.operation ?? '-'} session=${sessionId ?? '-'} provider=${provider ?? '-'} kind=${detail.kind}: ${detail.message}; cause=${detail.cause ?? '-'}`
  tryit(() =>
    report({
      message,
      error,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(provider === undefined ? {} : { provider })
    })
  )()
}

const failureBody = (
  error: Error,
  seen: RequestSeen,
  report: Report | undefined
): { status: number; failure: HyperFailureFields } => {
  reportInternal(error, seen, report)
  if (error instanceof HyperFailure) {
    return { status: statusFor(error.kind), failure: failureFields(error) }
  }
  return {
    status: 500,
    failure: failureFields(new HyperFailure('other', unfinished))
  }
}

const writeJson = (
  response: ServerResponse,
  status: number,
  body: ServeFailureBody | { ok: true; value: ServeResponseMap[ServeOperation] }
): void => {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store'
  })
  response.end(payload)
}

const writeSuccess = <Operation extends ServeOperation>(
  response: ServerResponse,
  operation: Operation,
  value: ServeResponseMap[Operation]
): void => {
  const parsed = serveResponseSchemas[operation].safeParse(value)
  if (!parsed.success) {
    throw new HyperFailure('other', unfinished)
  }
  writeJson(response, 200, { ok: true, value: parsed.data })
}

const writeFailure = (
  response: ServerResponse,
  error: Error,
  seen: RequestSeen,
  report: Report | undefined
): void => {
  if (response.headersSent) {
    reportInternal(error, seen, report)
    response.end()
    return
  }
  const { status, failure } = failureBody(error, seen, report)
  writeJson(response, status, { ok: false, failure })
}

const tokenMatches = (
  provided: string | undefined,
  expected: string
): boolean => {
  if (provided === undefined) return false
  const left = Buffer.from(provided)
  const right = Buffer.from(expected)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

const headerToken = (request: IncomingMessage): string | undefined => {
  const header = request.headers['x-capability-token']
  if (Array.isArray(header)) return header[0]
  return header
}

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      try {
        resolve(Buffer.concat(chunks).toString('utf8'))
      } catch (cause) {
        reject(
          new HyperFailure(
            'invalid-request',
            'The request could not be read.',
            {
              cause
            }
          )
        )
      }
    })
    request.on('error', error => {
      reject(
        new HyperFailure('invalid-request', 'The request could not be read.', {
          cause: error
        })
      )
    })
  })

type StreamGate<Line> = {
  push: (value: Line) => Promise<void>
  open: () => Promise<void>
  end: () => void
}

type SubscribeLine =
  | ServeResponseMap['subscribe']
  | z.infer<typeof streamDropSchema>
  | z.infer<typeof streamPositionSchema>

type ReadLine =
  | ConversationPart
  | ServeResponseMap['read']
  | z.infer<typeof streamEndSchema>
  | z.infer<typeof streamFailureSchema>

const streamGate = <Line>(response: ServerResponse): StreamGate<Line> => {
  const lines: string[] = []
  const gate = { streaming: false, flushing: false, ended: false }
  const waitUntilWritable = (): Promise<void> =>
    new Promise(resolve => {
      if (gate.ended || response.destroyed) {
        gate.ended = true
        resolve()
        return
      }
      const finish = (): void => {
        response.off('drain', finish)
        response.off('close', finish)
        resolve()
      }
      response.on('drain', finish)
      response.on('close', finish)
    })
  response.on('close', () => {
    gate.ended = true
  })
  const flush = async (): Promise<void> => {
    if (!gate.streaming || gate.flushing || gate.ended) return
    gate.flushing = true
    while (lines.length > 0 && !gate.ended) {
      const line = lines.shift()
      if (line === undefined) break
      const [error, accepted] = tryit(() => response.write(line))()
      if (error !== undefined) {
        gate.ended = true
        break
      }
      if (!accepted) await waitUntilWritable()
    }
    gate.flushing = false
    if (lines.length > 0 && !gate.ended) await flush()
  }
  return {
    async push(value) {
      if (gate.ended) return
      lines.push(`${JSON.stringify(value)}\n`)
      await flush()
    },
    async open() {
      if (gate.ended || gate.streaming) return
      response.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store'
      })
      // An empty catch-up has no body line. Without this the status line
      // stays buffered and the client waits forever for headers.
      response.flushHeaders()
      gate.streaming = true
      await flush()
    },
    end() {
      if (gate.ended) return
      gate.ended = true
      response.end()
    }
  }
}

/** Opens a gate's stream the first time it is needed. */
const lazyOpen = (gate: { open: () => Promise<void> }) => {
  const state = { opened: false }
  return {
    opened: () => state.opened,
    ensure: async (): Promise<void> => {
      if (state.opened) return
      state.opened = true
      await gate.open()
    }
  }
}

const listen = (server: ReturnType<typeof createServer>): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

/** Serves a session manager to other processes on this machine. */
export const serveSessionManager = async (
  manager: SessionManager,
  options: {
    /**
     * Told of a request that failed for a reason its caller can't act on.
     * Without it, nothing is said: Hyper never prints.
     */
    report?: Report
  } = {}
): Promise<ServedManager> => {
  const dataDirectory = manager.dataDirectory
  const file = dataFolder.endpoint(dataDirectory)
  const existing = await readEndpointFile(dataDirectory)
  if (existing.status === 'found') {
    // An owner whose start is not in this host's shape (e.g. a pre-release
    // Linux `startedAt`) can never be checked here: refuse, naming the file.
    const hostShape = hostProcessStartShape()
    if (
      hostShape !== null &&
      processStartHost(existing.endpoint) !== hostShape
    ) {
      throw recordOfAnotherShape("This data folder's endpoint file", file)
    }
    const identity = await identifyProcess(existing.endpoint)
    if (identity === 'alive') throw alreadyRunning()
    if (identity === 'unknown') {
      throw alreadyRunning('could not check whether the owner is still running')
    }
  }
  const observed = await readProcessStart(process.pid)
  if (observed.status !== 'running') {
    throw new HyperFailure(
      'other',
      'The current process could not be identified.',
      { cause: observed.detail }
    )
  }
  const tokenFile = await createTokenFile(dataFolder.token(dataDirectory))
  const signIns = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >()
  const server = createServer((request, response) => {
    void handle(
      manager,
      tokenFile.token,
      request,
      response,
      signIns,
      options.report
    )
  })
  server.requestTimeout = 0
  await listen(server)
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.closeAllConnections()
    server.close()
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager could not bind to a local port.'
    )
  }
  const endpoint = {
    port: address.port,
    pid: process.pid,
    ...observed.start,
    tokenFile: tokenFile.filePath
  }
  const [writeError] = await tryit(() =>
    writeAtomic(file, `${JSON.stringify(endpoint)}\n`)
  )()
  if (writeError !== undefined) {
    server.closeAllConnections()
    server.close()
    throw new HyperFailure(
      'hyper-unavailable',
      'The session manager endpoint could not be written.',
      { cause: writeError }
    )
  }
  const served = { closed: false }
  return {
    port: address.port,
    endpointFile: file,
    async close() {
      if (served.closed) return
      served.closed = true
      server.closeAllConnections()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
      })
      await rm(file, { force: true })
    }
  }
}

const handle = async (
  manager: SessionManager,
  token: string,
  request: IncomingMessage,
  response: ServerResponse,
  signIns: Map<string, { controller: AbortController; done: Promise<void> }>,
  report: Report | undefined
): Promise<void> => {
  // Filled once the body is read, so a failure names what was asked.
  const seen: RequestSeen = { operation: null, sessionId: null }
  try {
    if (request.method !== 'POST' || request.url !== '/') {
      throw new HyperFailure(
        'invalid-request',
        'The request could not be read.'
      )
    }
    if (!tokenMatches(headerToken(request), token)) {
      throw new HyperFailure(
        'unauthorized',
        'The request did not include a valid token.'
      )
    }
    const text = await readBody(request)
    const [parseError, json] = tryit(() => parseJsonText(text))()
    if (parseError !== undefined) {
      throw new HyperFailure(
        'invalid-request',
        'The request could not be read.',
        { cause: parseError }
      )
    }
    const parsed = serveRequestSchema.safeParse(json)
    if (!parsed.success) {
      throw new HyperFailure('invalid-request', unreadableRequest)
    }
    seen.operation = parsed.data.operation
    seen.sessionId =
      'sessionId' in parsed.data && typeof parsed.data.sessionId === 'string'
        ? parsed.data.sessionId
        : null
    const controller = new AbortController()
    response.once('close', () => controller.abort())
    await dispatch(
      manager,
      parsed.data,
      response,
      controller.signal,
      signIns,
      report
    )
  } catch (error) {
    // A thrown value that is not an Error carries nothing safe to read.
    writeFailure(
      response,
      error instanceof Error
        ? error
        : new HyperFailure('other', unfinished, {
            cause: error
          }),
      seen,
      report
    )
  }
}

const dispatch = async (
  manager: SessionManager,
  body: ReturnType<typeof serveRequestSchema.parse>,
  response: ServerResponse,
  signal: AbortSignal,
  signIns: Map<string, { controller: AbortController; done: Promise<void> }>,
  report: Report | undefined
): Promise<void> => {
  switch (body.operation) {
    case 'checkForUpdate':
      writeSuccess(
        response,
        body.operation,
        await manager.checkForUpdate({ provider: body.provider, signal })
      )
      return
    case 'status':
      writeSuccess(
        response,
        body.operation,
        await manager.status({ provider: body.provider, signal })
      )
      return
    case 'listCatalogue':
      writeSuccess(
        response,
        body.operation,
        await manager.listCatalogue({
          provider: body.provider,
          signal,
          ...(body.refresh === undefined ? {} : { refresh: body.refresh })
        })
      )
      return
    case 'usageHistory':
      writeSuccess(
        response,
        body.operation,
        await manager.usageHistory({
          timeZone: body.timeZone,
          ...(body.since === undefined ? {} : { since: body.since })
        })
      )
      return
    case 'planLimits':
      writeSuccess(
        response,
        body.operation,
        await manager.planLimits({ provider: body.provider, signal })
      )
      return
    case 'readResource':
      writeSuccess(
        response,
        body.operation,
        await manager.readResource({
          sessionId: body.sessionId,
          server: body.server,
          uri: body.uri,
          signal
        })
      )
      return
    case 'listWork':
      writeSuccess(
        response,
        body.operation,
        await manager.listWork({ sessionId: body.sessionId, signal })
      )
      return
    case 'cancelWork':
      writeSuccess(
        response,
        body.operation,
        await manager.cancelWork({
          sessionId: body.sessionId,
          workId: body.workId,
          signal
        })
      )
      return
    case 'callTool':
      writeSuccess(
        response,
        body.operation,
        await manager.callTool({
          sessionId: body.sessionId,
          server: body.server,
          tool: body.tool,
          ...(body.arguments === undefined
            ? {}
            : { arguments: body.arguments }),
          signal
        })
      )
      return
    case 'cancelAllWork':
      writeSuccess(
        response,
        body.operation,
        await manager.cancelAllWork({ sessionId: body.sessionId, signal })
      )
      return
    case 'readWorkOutput':
      writeSuccess(
        response,
        body.operation,
        await manager.readWorkOutput({
          sessionId: body.sessionId,
          workId: body.workId,
          signal
        })
      )
      return
    case 'reorderWork':
      writeSuccess(
        response,
        body.operation,
        await manager.reorderWork({
          sessionId: body.sessionId,
          workIds: body.workIds,
          signal
        })
      )
      return
    case 'editWork':
      writeSuccess(
        response,
        body.operation,
        await manager.editWork({
          sessionId: body.sessionId,
          workId: body.workId,
          text: body.text,
          signal
        })
      )
      return
    case 'startWork':
      writeSuccess(
        response,
        body.operation,
        await manager.startWork({
          sessionId: body.sessionId,
          workId: body.workId,
          signal
        })
      )
      return
    case 'listCommands':
      writeSuccess(
        response,
        body.operation,
        await manager.listCommands(
          'sessionId' in body.input
            ? { sessionId: body.input.sessionId, signal }
            : {
                provider: body.input.provider,
                folder: body.input.folder,
                signal
              }
        )
      )
      return
    case 'versionsInUse':
      writeSuccess(response, body.operation, await manager.versionsInUse())
      return
    case 'listSessions':
      writeSuccess(response, body.operation, await manager.listSessions())
      return
    case 'leftAtOpen':
      writeSuccess(response, body.operation, await manager.leftAtOpen())
      return
    case 'getSession':
      writeSuccess(
        response,
        body.operation,
        await manager.getSession({ sessionId: body.sessionId })
      )
      return
    case 'read':
    case 'readEntries':
    case 'readEntriesWithBudget':
    case 'readAfterEntries':
    case 'readTurns':
      await writeRead(manager, body, response, report)
      return
    case 'stopEverything':
      await manager.stopEverything({ signal })
      writeSuccess(response, body.operation, null)
      return
    case 'startSignIn': {
      const previous = signIns.get(body.provider)
      previous?.controller.abort()
      const controller = new AbortController()
      const started = (async () => {
        await previous?.done
        return manager.startSignIn({
          provider: body.provider,
          signal: controller.signal,
          ...(body.lane === undefined ? {} : { lane: body.lane }),
          ...(body.inputs === undefined ? {} : { inputs: body.inputs })
        })
      })()
      const entry = {
        controller,
        done: started
          .then(signIn => signIn.finished)
          .then(
            () => undefined,
            () => undefined
          )
      }
      signIns.set(body.provider, entry)
      void entry.done.then(() => {
        if (signIns.get(body.provider) === entry) signIns.delete(body.provider)
      })
      writeSuccess(response, body.operation, await started)
      return
    }
    case 'submitSignIn':
      await manager.submitSignIn({
        provider: body.provider,
        inputs: body.inputs,
        signal
      })
      writeSuccess(response, body.operation, null)
      return
    case 'setup':
      writeSuccess(
        response,
        body.operation,
        await manager.setup({ provider: body.provider, signal })
      )
      return
    case 'cancelInstall':
      await manager.cancelInstall({
        provider: body.provider,
        runId: body.runId
      })
      writeSuccess(response, body.operation, null)
      return
    case 'install':
      await writeInstall(manager, body.provider, response)
      return
    case 'send':
      writeSuccess(
        response,
        body.operation,
        await manager.send({
          sessionId: body.sessionId,
          prompt: body.prompt,
          ...(body.images === undefined ? {} : { images: body.images }),
          ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
          ...(body.role === undefined ? {} : { role: body.role }),
          ...(body.commandId === undefined
            ? {}
            : { commandId: body.commandId }),
          ...(body.queue === undefined ? {} : { queue: body.queue })
        })
      )
      return
    case 'stop':
      writeSuccess(
        response,
        body.operation,
        await manager.stop({
          sessionId: body.sessionId,
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'releaseQueue':
      writeSuccess(
        response,
        body.operation,
        await manager.releaseQueue({
          sessionId: body.sessionId,
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'continueTurn':
      writeSuccess(
        response,
        body.operation,
        await manager.continueTurn({
          sessionId: body.sessionId,
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'setGoal':
      writeSuccess(
        response,
        body.operation,
        await manager.setGoal({
          sessionId: body.sessionId,
          objective: body.objective,
          ...(body.tokenBudget === undefined
            ? {}
            : { tokenBudget: body.tokenBudget }),
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'pauseGoal':
    case 'resumeGoal':
    case 'clearGoal':
      writeSuccess(
        response,
        body.operation,
        await manager[body.operation]({
          sessionId: body.sessionId,
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'restartAgent':
      writeSuccess(
        response,
        body.operation,
        await manager.restartAgent({ sessionId: body.sessionId, signal })
      )
      return
    case 'answerApproval':
    case 'answerApprovalWithContent': {
      const { operation, ...input } = body
      writeSuccess(
        response,
        operation,
        // Fields that don't go together are the manager's to refuse.
        await manager.answerApproval(
          input as Parameters<SessionManager['answerApproval']>[0]
        )
      )
      return
    }
    case 'declineQuestion':
      writeSuccess(
        response,
        body.operation,
        await manager.declineQuestion({
          sessionId: body.sessionId,
          questionId: body.questionId,
          ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'compact':
      writeSuccess(
        response,
        body.operation,
        await manager.compact({
          sessionId: body.sessionId,
          ...(body.instructions === undefined
            ? {}
            : { instructions: body.instructions }),
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'answerQuestion':
      writeSuccess(
        response,
        body.operation,
        await manager.answerQuestion({
          sessionId: body.sessionId,
          questionId: body.questionId,
          answers: body.answers,
          ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
          ...(body.commandId === undefined ? {} : { commandId: body.commandId })
        })
      )
      return
    case 'startSession':
      writeSuccess(
        response,
        body.operation,
        await manager.startSession(startFields(body))
      )
      return
    case 'forkSessionWithoutHistory':
      writeSuccess(
        response,
        body.operation,
        await manager.forkSession(omit(body, ['operation']))
      )
      return
    case 'forkSession':
      throw new HyperFailure(
        'invalid-request',
        'This Hyper no longer copies history when forking. Upgrade the client to request a marker-only fork.',
        { sessionId: body.sessionId }
      )
    case 'summarizeRange':
      writeSuccess(
        response,
        body.operation,
        await manager.summarizeRange({ ...omit(body, ['operation']), signal })
      )
      return
    case 'summarize':
      writeSuccess(
        response,
        body.operation,
        await manager.summarize({
          sessionId: body.sessionId,
          ...(body.commandId === undefined
            ? {}
            : { commandId: body.commandId }),
          ...summaryPointOf(body),
          ...(body.summary === undefined ? {} : { summary: body.summary }),
          ...(body.instructions === undefined
            ? {}
            : { instructions: body.instructions }),
          ...(body.includeUserMessages === undefined
            ? {}
            : { includeUserMessages: body.includeUserMessages }),
          ...(body.writeTranscriptFile === undefined
            ? {}
            : { writeTranscriptFile: body.writeTranscriptFile }),
          ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
          ...(body.summarizer === undefined
            ? {}
            : {
                summarizer: {
                  ...(body.summarizer.provider === undefined
                    ? {}
                    : { provider: body.summarizer.provider }),
                  ...(body.summarizer.model === undefined
                    ? {}
                    : { model: body.summarizer.model }),
                  ...(body.summarizer.settings === undefined
                    ? {}
                    : { settings: body.summarizer.settings })
                }
              })
        })
      )
      return
    case 'restoreTo':
      writeSuccess(
        response,
        body.operation,
        await manager.restoreTo({
          sessionId: body.sessionId,
          ...(body.commandId === undefined
            ? {}
            : { commandId: body.commandId }),
          at: body.at,
          ...(body.handoff === undefined ? {} : { handoff: body.handoff })
        })
      )
      return
    case 'setHostTools':
      writeSuccess(
        response,
        body.operation,
        await manager.setHostTools({
          sessionId: body.sessionId,
          hostTools: body.hostTools,
          ...(body.ifBusy === undefined ? {} : { ifBusy: body.ifBusy })
        })
      )
      return
    case 'planSwitch':
      writeSuccess(
        response,
        body.operation,
        await manager.planSwitch({
          sessionId: body.sessionId,
          provider: body.provider,
          ...(body.model === undefined ? {} : { model: body.model })
        })
      )
      return
    case 'handoff':
      writeSuccess(
        response,
        body.operation,
        await manager.handoff({
          sessionId: body.sessionId,
          provider: body.provider,
          ...(body.model === undefined ? {} : { model: body.model }),
          ...(body.template === undefined ? {} : { template: body.template }),
          ...(body.history === undefined ? {} : { history: body.history }),
          ...(body.limits === undefined ? {} : { limits: body.limits }),
          ...(body.summary === undefined ? {} : { summary: body.summary })
        })
      )
      return
    case 'readConversation':
      writeSuccess(
        response,
        body.operation,
        await manager.readConversation({
          sessionId: body.sessionId,
          ...(body.fromTurn === undefined ? {} : { fromTurn: body.fromTurn }),
          ...(body.toTurn === undefined ? {} : { toTurn: body.toTurn })
        })
      )
      return
    case 'ask':
      writeSuccess(
        response,
        body.operation,
        await manager.ask({ ...omit(body, ['operation']), signal })
      )
      return
    case 'switchSession':
      writeSuccess(
        response,
        body.operation,
        await manager.switchSession({
          sessionId: body.sessionId,
          ...(body.commandId === undefined
            ? {}
            : { commandId: body.commandId }),
          provider: body.provider,
          model: body.model,
          ...(body.settings === undefined ? {} : { settings: body.settings }),
          ...(body.harnessOptions === undefined
            ? {}
            : { harnessOptions: body.harnessOptions }),
          handoff: body.handoff,
          ...(body.fullHandoff === undefined
            ? {}
            : { fullHandoff: body.fullHandoff }),
          throughEventId: body.throughEventId,
          ...(body.built === undefined ? {} : { built: body.built }),
          signal
        })
      )
      return
    case 'deleteSession':
      await manager.deleteSession({ ...omit(body, ['operation']), signal })
      writeSuccess(response, body.operation, null)
      return
    case 'changeSelection':
      writeSuccess(
        response,
        body.operation,
        await manager.changeSelection({
          sessionId: body.sessionId,
          model: body.model,
          ...(body.settings === undefined ? {} : { settings: body.settings }),
          ...(body.harnessOptions === undefined
            ? {}
            : { harnessOptions: body.harnessOptions })
        })
      )
      return
    case 'subscribe':
      await writeSubscribe(manager, body, response)
      return
    default:
      unreachable(body)
  }
}

// Leaving the stream detaches that subscription. It does not cancel the
// install. A run that did not start is one immediate frame and no start.
const writeInstall = async (
  manager: SessionManager,
  providerId: string,
  response: ServerResponse
): Promise<void> => {
  const gate = streamGate<InstallFrame>(response)
  const connection: {
    closed: boolean
    iterator: AsyncIterator<InstallEvent> | null
  } = { closed: false, iterator: null }
  response.on('close', () => {
    connection.closed = true
    void connection.iterator?.return?.()
    gate.end()
  })
  const started = await manager.install({ provider: providerId })
  if (connection.closed || response.destroyed) {
    if (started.outcome === 'started')
      await started.run.events()[Symbol.asyncIterator]().return?.()
    return
  }
  if (started.outcome !== 'started') {
    await gate.open()
    await gate.push({ type: 'immediate', result: started })
    gate.end()
    return
  }
  const iterator = started.run.events()[Symbol.asyncIterator]()
  connection.iterator = iterator
  await gate.open()
  await gate.push({
    type: 'start',
    runId: started.run.runId,
    command: started.run.command
  })
  const pulling = { go: true }
  while (pulling.go) {
    const next = await iterator.next()
    if (next.done === true) {
      pulling.go = false
    } else {
      await gate.push(next.value)
    }
  }
  // A client that left only detached. The install keeps running.
  if (response.destroyed) return
  const result = await started.run.result
  if (response.destroyed) return
  await gate.push({ type: 'result', result })
  gate.end()
}

const writeSubscribe = async (
  manager: SessionManager,
  body: Extract<
    ReturnType<typeof serveRequestSchema.parse>,
    { operation: 'subscribe' }
  >,
  response: ServerResponse
): Promise<void> => {
  const gate = streamGate<SubscribeLine>(response)
  const stream = lazyOpen(gate)
  const live: { stop: () => void; ended: boolean } = {
    stop: () => undefined,
    ended: false
  }
  const finish = (): void => {
    if (live.ended) return
    live.ended = true
    live.stop()
    gate.end()
  }
  response.on('close', finish)
  let sentPosition = false
  const sendPosition = async (position: SequencePosition): Promise<void> => {
    await stream.ensure()
    await gate.push({ stream: 'position', ...position })
    sentPosition = true
  }
  const [error, stop] = await tryit(() =>
    manager.subscribe(
      {
        sessionId: body.sessionId,
        after: body.after,
        ...(body.raw === undefined ? {} : { raw: body.raw }),
        ...(body.types === undefined
          ? {}
          : {
              types: body.types as NonNullable<
                Parameters<SessionManager['subscribe']>[0]['types']
              >
            }),
        onPosition: sendPosition,
        onDrop: drop => {
          if (live.ended) return
          live.ended = true
          void stream
            .ensure()
            .then(() => gate.push(dropLine(drop)))
            .then(() => {
              live.stop()
              gate.end()
            })
        }
      },
      async entry => {
        await stream.ensure()
        await gate.push(entry)
      }
    )
  )()
  if (error !== undefined || stop === undefined) {
    if (!stream.opened()) throw error
    finish()
    return
  }
  live.stop = stop
  if (live.ended || response.destroyed) {
    stop()
    return
  }
  await stream.ensure()
  if (stop.epoch !== undefined && stop.through !== undefined) {
    if (!sentPosition)
      await sendPosition({
        epoch: stop.epoch,
        through: stop.through,
        ...(stop.reset === undefined ? {} : { reset: stop.reset })
      })
    if (stop.reset) finish()
  }
}

// A read streams its entries, one per line, then an end line. A failure
// before the first entry is an ordinary failure response; after it, a
// failure line ends the stream. A client that leaves ends the read.
const writeRead = async (
  manager: SessionManager,
  body: Extract<
    ReturnType<typeof serveRequestSchema.parse>,
    {
      operation:
        | 'read'
        | 'readEntries'
        | 'readEntriesWithBudget'
        | 'readAfterEntries'
        | 'readTurns'
    }
  >,
  response: ServerResponse,
  report: Report | undefined
): Promise<void> => {
  const gate = streamGate<ReadLine>(response)
  const stream = lazyOpen(gate)
  const push = async (entry: ReadLine): Promise<void> => {
    if (response.destroyed)
      throw new HyperFailure('cancelled', 'The reader left.')
    await stream.ensure()
    await gate.push(entry)
  }
  const [error, result] = await tryit(async () => {
    if (body.operation === 'readTurns') {
      const parts = manager.readTurns(body)
      for (;;) {
        const next = await parts.next()
        if (next.done === true)
          return {
            older: false,
            newer: false,
            ...(next.value.historyVersion === undefined
              ? {}
              : { historyVersion: next.value.historyVersion }),
            ...(next.value.activeFrom === undefined
              ? {}
              : { activeFrom: next.value.activeFrom })
          }
        await push(next.value)
      }
    }
    if (
      body.operation === 'readEntries' ||
      body.operation === 'readEntriesWithBudget'
    )
      return manager.read(
        {
          sessionId: body.sessionId,
          entries: body.entries,
          types: body.types as readonly [
            PublicEntry['type'],
            ...PublicEntry['type'][]
          ],
          ...(body.operation === 'readEntriesWithBudget'
            ? { maxDecodeBytes: body.maxDecodeBytes }
            : {}),
          ...(body.before === undefined ? {} : { before: body.before }),
          ...(body.raw === undefined ? {} : { raw: body.raw })
        },
        push
      )
    if (body.operation === 'readAfterEntries')
      return manager.read(
        {
          sessionId: body.sessionId,
          after: body.after,
          entries: body.entries,
          ...(body.raw === undefined ? {} : { raw: body.raw }),
          ...(body.types === undefined
            ? {}
            : { types: body.types as readonly PublicEntry['type'][] })
        },
        push
      )
    return manager.read(
      {
        sessionId: body.sessionId,
        ...(body.after === undefined ? {} : { after: body.after }),
        ...(body.before === undefined ? {} : { before: body.before }),
        ...(body.messages === undefined ? {} : { messages: body.messages }),
        ...(body.raw === undefined ? {} : { raw: body.raw }),
        ...(body.types === undefined
          ? {}
          : {
              types: body.types as NonNullable<
                Parameters<SessionManager['read']>[0]['types']
              >
            })
      },
      push
    )
  })()
  if (error !== undefined) {
    if (!stream.opened()) throw error
    const { failure } = failureBody(
      error,
      {
        operation: body.operation,
        sessionId: body.sessionId
      },
      report
    )
    await gate.push({ stream: 'failure', failure })
    gate.end()
    return
  }
  await stream.ensure()
  await gate.push({ stream: 'end', ...result })
  gate.end()
}

const dropLine = (drop: SubscriberDrop): z.infer<typeof streamDropSchema> => ({
  stream: 'drop',
  reason: drop.reason,
  lastEventId: drop.lastEventId,
  ...(drop.lastCursor === undefined ? {} : { lastCursor: drop.lastCursor })
})
