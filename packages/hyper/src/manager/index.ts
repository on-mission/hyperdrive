import { type Dirent, existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { tryit } from 'radash'
import { compact } from '../conversation/compact.js'
import { prepareForkIndex } from '../conversation/fork-index.js'
import { Handoff } from '../conversation/handoff.js'
import {
  createHistoryProjection,
  interruptCompaction,
  projectHistory,
  savedApprovalFact,
  stopOpenTool,
  withSessionSelection
} from '../conversation/history.js'
import { cleanupScratch } from '../conversation/scratch.js'
import { extendTurnIndex } from '../conversation/turn-index-cache.js'
import { assertIdentifier, createId, identifierSchema } from '../events/id.js'
import { type JsonObject, jsonValueSchema } from '../events/json.js'
import type { NamedModel } from '../events/model-name.js'
import { resolveModelName } from '../events/model-name.js'
import type {
  ApprovalRequested,
  ApprovalResolved,
  Subscription
} from '../events/projection.js'
import {
  createSharedProjection,
  eventId,
  isRawSlot,
  makeEntry,
  rawSlot,
  subscribeEntries
} from '../events/projection.js'
import { publicEntry } from '../events/public-entry.js'
import { readerCacheVersion } from '../events/reader-cache.js'
import {
  readRecentWindow,
  type recentPart,
  recentWindow
} from '../events/recent.js'
import type {
  GoalAction,
  GoalResult,
  LogEntry,
  MessageRole,
  SharedEntry
} from '../events/schema.js'
import { logEntrySchema } from '../events/schema.js'
import { type StoredSend, storedSendOf } from '../events/send-input.js'
import {
  type ConversationCursor,
  conversationCursorSchema,
  rowEndSequence,
  sequenceStride
} from '../events/sequence.js'
import { createSequencedProjection } from '../events/sequenced-projection.js'
import {
  sessionViewSchema,
  unreadableSessionSchema,
  vendorToolsSchema
} from '../events/session-types.js'
import { deliversEntry, walkTypes } from '../events/typed-read.js'
import type {
  DeclaredToolSet,
  Failure,
  JsonValue,
  ProviderId,
  SessionId,
  SessionSettings
} from '../events/values.js'
import {
  failureDataSchema,
  failureFields,
  HyperFailure,
  operationFailure,
  savedFailureCause,
  unsupportedByProvider
} from '../failure.js'
import { changeDiagnostic } from '../host/change/diagnostic.js'
import {
  appendDeletedBindings,
  sweepDeletedSessions
} from '../host/deleted-sessions.js'
import {
  activeFromOf,
  HistoryRewritten,
  pageRows,
  wholePages
} from '../host/files/session-history.js'
import type { SavedSnapshotTiming } from '../host/files/session-snapshot.js'
import type { KeeperHostOptions } from '../host/host.js'
import { createKeeperHost } from '../host/host.js'
import { createLeftAtOpen } from '../host/left-at-open.js'
import {
  initialObservedQueue,
  observeQueueEntry
} from '../host/message-queue.js'
import { UnreadableMessageTail } from '../host/message-tail-store.js'
import type { SendResult } from '../host/send/types.js'
import type { HistoryRaw } from '../host/session-store.js'
import {
  beginStartup,
  createStartupPhases,
  type StartupPhases,
  withStartupPhases
} from '../host/startup-phases.js'
import type { StoreMigrationProgress } from '../host/store-migrations/stores.js'
import { storeOpenFailure } from '../host/store-migrations/stores.js'
import { type StoreSlice, storeWork } from '../host/store-work.js'
import {
  backgroundTurn,
  foregroundRead,
  timeSlice
} from '../host/time-slice.js'
import type { RequestId } from '../keeper/record.js'
import { dataFolder } from '../platform/data-folder.js'
import { isErrno } from '../platform/index.js'
import { processView } from '../platform/keeper-process.js'
import { Catalogue, settingsSchema } from '../providers/catalogue.js'
import {
  findProvider,
  type OpenRequest,
  type WorkRequest
} from '../providers/contract.js'
import type { ProviderSupport } from '../providers/index.js'
import { createBackgroundWork } from './background-work.js'
import { conversationMethods } from './conversation.js'
import { checkHarnessOptions } from './harness-options.js'
import { requireMessageRole } from './message-role.js'
import { createMessageTail, maxEntrySeekRows } from './message-tail.js'
import { createProviderServices } from './provider-services.js'
import type { Diagnostic } from './public.js'
import { readRecent } from './recent.js'
import { checkCommandKind, createRouting } from './routing.js'
import { sessionSettings } from './session-settings.js'
import type { AnyHostTools } from './tools.js'
import { configureTools, selectTools } from './tools.js'
import type { SessionManager, StopWait } from './types.js'

export {
  createSessionManager,
  type Diagnostic,
  type SessionManagerOptions
} from './public.js'

export type { SessionManager } from './types.js'

export type KeeperInterfaceOptions = {
  dataDirectory: string
  keeperBinary: string
  nodeBinary: string
  socketRoot: string
  providers: KeeperHostOptions['providers']
  lockTimeoutMs?: number
  hostTools?: AnyHostTools
  nameModel?: (provider: string, model: string) => NamedModel
  report?: (diagnostic: Diagnostic) => void
  /**
   * Startup phase timings. Only the consumer's `report`, so this never
   * falls through to stderr.
   */
  startupReport?: (diagnostic: Diagnostic) => void
  holdShell?: () => { firstRead(): Promise<void>; release(): void }
  onCaughtUp?: (event: { sessionId: string }) => void
  /** Progress while older session stores are brought up to date at open. */
  onStoreMigration?: (progress: StoreMigrationProgress) => void
}

type PendingRequest = { id: RequestId; what: OpenRequest }

const publicQuestionId = ({ id, what }: PendingRequest): string => {
  if (
    what.kind === 'question' &&
    what.question !== null &&
    typeof what.question === 'object' &&
    !Array.isArray(what.question) &&
    typeof what.question['questionId'] === 'string' &&
    what.question['questionId'].length > 0
  )
    return what.question['questionId']
  return id
}
type ApprovalAttempt = {
  commandId: string
  sessionId: string
  choice?: ApprovalRequested['choices'][number]
  note?: string
  content?: JsonObject
  response: boolean
  failure?: HyperFailure
  result: ReturnType<typeof Promise.withResolvers<ApprovalResolved['outcome']>>
}
type KeeperHost = ReturnType<typeof createKeeperHost>

const asId = (id: string): SessionId => {
  const parsed = identifierSchema.safeParse(id)
  if (!parsed.success)
    throw new HyperFailure('invalid-request', 'The session id is not valid.')
  return parsed.data as SessionId
}
const closedApproval = (sessionId: string) =>
  new HyperFailure('invalid-request', 'That approval is no longer open.', {
    sessionId
  })
const releasedFolder = () =>
  new HyperFailure(
    'hyper-unavailable',
    'The session manager has released this folder.'
  )
const isRefusal = (value: object): value is { readonly refused: Failure } =>
  'refused' in value

const reject = (failure: Failure, sessionId: string): never => {
  throw operationFailure(failure, { sessionId })
}

export const createSessionManagerForKeeper = (
  options: KeeperInterfaceOptions
): Promise<SessionManager> => {
  const startupPhases =
    options.startupReport === undefined ? undefined : createStartupPhases()
  return withStartupPhases(startupPhases, () =>
    openSessionManager(options, startupPhases)
  )
}

const openSessionManager = async (
  options: KeeperInterfaceOptions,
  startupPhases: StartupPhases | undefined
): Promise<SessionManager> => {
  const startupWall = performance.now()
  let startupReported = false
  const startupReplays: Promise<unknown>[] = []
  const reportStartup = (): void => {
    if (startupReported || startupPhases === undefined) return
    startupReported = true
    const wallMs = performance.now() - startupWall
    startupPhases.seal()
    const emit = () => {
      try {
        options.startupReport?.({ message: startupPhases.format(wallMs) })
      } catch {
        // A report observer cannot change startup.
      } finally {
        startupPhases.close()
      }
    }
    if (startupReplays.length === 0) emit()
    else {
      void Promise.allSettled(startupReplays).then(emit)
      startupReplays.length = 0
    }
  }
  const nodeBinary = resolve(options.nodeBinary)
  try {
    for (const provider of options.providers)
      provider.configure?.({
        nodeBinary,
        report: diagnostic => {
          tryit(() => options.report?.(diagnostic))()
        }
      })
  } catch (error) {
    reportStartup()
    throw error
  }
  const dataDirectory = resolve(options.dataDirectory)
  const hasSession = (id: SessionId) =>
    existsSync(join(dataDirectory, 'sessions', id, 'session.sqlite'))
  /**
   * The session a `readResource()` or `callTool()` reaches through: refused
   * when its provider declares no such call, and when its agent is not
   * running, since Hyper starts no agent to serve one.
   */
  const toolUiSession = (
    id: string,
    call: 'readResource' | 'callTool'
  ): SessionId => {
    const sessionId = asId(id)
    if (!hasSession(sessionId)) history(id)
    const snapshot = host.sessionSnapshot({ sessionId })
    const providerId = snapshot.definition.providerId
    const support = services.metadata(providerId)?.support.toolUi
    if (support === undefined || support === false || !support[call])
      throw unsupportedByProvider(
        providerId,
        'toolUi',
        `${providerId} has no ${call === 'readResource' ? 'resource read' : 'tool call'} for a page.`,
        sessionId
      )
    if (snapshot.agentGone)
      throw new HyperFailure(
        'invalid-request',
        "The session's agent is not running. It reaches the MCP server through the agent; Hyper does not start one for this call.",
        { sessionId, provider: providerId }
      )
    return sessionId
  }
  const toolUiAnswer = <T extends object>(
    answer: T | { readonly refused: Failure } | null,
    sessionId: SessionId
  ): T => {
    if (answer === null)
      throw new HyperFailure(
        'provider-unavailable',
        'The agent ended before it answered.',
        { sessionId }
      )
    if (isRefusal(answer)) return reject(answer.refused, sessionId)
    return answer
  }
  const subscriptions = new Map<string, Set<Subscription>>()
  const endAdmissions = new WeakMap<Subscription, ConversationCursor>()
  /** Subscriptions still replaying, before they join `subscriptions`. */
  const replaying = new Map<string, Set<Subscription>>()
  const liveReads = new Map<
    string,
    {
      epoch: string
      tail: ReturnType<KeeperHost['readLiveHistory']>['tail']
      project: ReturnType<typeof createSharedProjection>
      anchor: import('../events/schema.js').SharedEntry | undefined
    }
  >()
  /** A paged catch-up of a session's shared live state while it runs; commits made meanwhile wait for it. */
  const liveCatchUps = new Map<string, Promise<void>>()
  const savedReaderTails = new Map<
    string,
    ReturnType<KeeperHost['readLiveHistory']>['tail']
  >()
  const pending = new Map<string, Map<RequestId, PendingRequest>>()
  const approvals = new Map<RequestId, ApprovalAttempt>()
  /** Restarts the consumer asked for, by session, while they run. */
  const restarting = new Map<SessionId, Promise<{ restarted: true }>>()
  /** Why each failed session's agent can't be driven, and what the consumer may do. */
  const failed = new Map<
    SessionId,
    { failure: Failure; options: readonly 'restart-agent'[] }
  >()
  /** Sessions whose history can be published. One being created waits. */
  const known = new Set<string>()
  const pendingCommits = new Set<string>()
  let broadcasting = false
  const stops = new Map<string, Promise<'idle' | 'stopped'>>()
  const tools =
    options.hostTools === undefined
      ? undefined
      : configureTools(options.hostTools, options.report, sessionId =>
          [...stops.keys()].some(key => key.startsWith(`${sessionId}/`))
        )
  const declarations = tools?.declarations ?? { hash: 'empty', tools: [] }
  const toolRunner = tools?.run
  let phase: 'open' | 'releasing' | 'detached' | 'closed' = 'open'
  let opening = true
  let releasing: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let stoppingAll: Promise<void> | undefined

  const admitRead = (): void => {
    if (phase !== 'open') throw releasedFolder()
  }
  const unreadableHistory = new WeakSet<HyperFailure>()
  /** The session's provider and its held-work facts; throws when it has none. */
  const workSupport = (sessionId: string) => {
    const id = asId(sessionId)
    if (!hasSession(id)) history(sessionId)
    const providerId = host.sessionSnapshot({ sessionId: id }).definition
      .providerId
    const work = findProvider(options.providers, providerId)?.support.work
    if (work === undefined || work === false)
      throw unsupportedByProvider(
        providerId,
        'work',
        `${providerId} reports no held work.`,
        id
      )
    return { id, provider: providerId, work }
  }
  /**
   * Sends one held-work request to the session's running agent. The agent
   * isn't started for it: starting it can start held work.
   */
  const workControl = async (
    sessionId: string,
    request: WorkRequest,
    offered: (work: Exclude<ProviderSupport['work'], false>) => boolean,
    signal?: AbortSignal
  ) => {
    admitRead()
    const { id, provider, work } = workSupport(sessionId)
    if (!offered(work))
      throw unsupportedByProvider(
        provider,
        'work',
        `${provider} does not offer this control for its held work.`,
        id
      )
    const result = await host.askWork(id, request, signal)
    if (result === null)
      throw new HyperFailure(
        'invalid-request',
        "The session's agent is not running. Hyper does not start it for held work, since starting it can start held work.",
        { provider, sessionId: id }
      )
    if ('refused' in result) return reject(result.refused, id)
    return result
  }
  const history = (sessionId: string, raw = false) => {
    const id = asId(sessionId)
    if (!hasSession(id))
      throw new HyperFailure(
        'session-not-found',
        'No session exists with that id.',
        { sessionId: id }
      )
    try {
      return host.readHistory({ sessionId: id, raw })
    } catch (cause) {
      const error = new HyperFailure(
        'other',
        'The session log could not be read.',
        { cause, sessionId: id }
      )
      unreadableHistory.add(error)
      throw error
    }
  }
  const report = (
    message: string,
    context: Omit<Diagnostic, 'message'> = {}
  ): void => {
    try {
      options.report?.({ message, ...context })
    } catch {
      // Reporting is an observer.
    }
  }
  const indexedEntries = (
    sessionId: SessionId,
    values: readonly JsonValue[],
    background = false
  ): LogEntry[] =>
    values.flatMap(value => {
      const event = logEntrySchema.safeParse(value)
      if (event.success) return [event.data]
      const message = 'A saved session entry could not be read.'
      if (background) {
        report(`${sessionId}: ${message} ${event.error.message}`)
        return []
      }
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        value['type'] === 'command' &&
        value['state'] === 'settled' &&
        value['outcome'] === 'failed'
      ) {
        const failure = value['failure']
        if (
          failure !== null &&
          typeof failure === 'object' &&
          !Array.isArray(failure)
        ) {
          const known = failureDataSchema
            .pick({ kind: true, message: true })
            .safeParse(failure)
          if (
            known.success &&
            logEntrySchema.safeParse({ ...value, failure: known.data }).success
          )
            throw new HyperFailure(known.data.kind, known.data.message, {
              sessionId,
              cause: event.error,
              raw: value
            })
        }
      }
      throw new HyperFailure('other', message, {
        sessionId,
        cause: event.error,
        raw: value
      })
    })
  const commandLog = (
    sessionId: string,
    commandId: string,
    countStores?: (count: number) => void
  ): LogEntry[] => {
    const id = asId(sessionId)
    if (!hasSession(id)) history(sessionId)
    return indexedEntries(id, host.commandEvents(id, commandId, countStores))
  }
  const nameModel = (provider: string, model: string): NamedModel =>
    options.nameModel?.(provider, model) ??
    resolveModelName(model, services.metadata(provider)?.parseModelId)
  const reportedRejections = new Set<string>()
  const reportRejectedEvent = (message: string, entryId: string): void => {
    if (options.report === undefined || reportedRejections.has(entryId)) return
    reportedRejections.add(entryId)
    options.report({ message })
  }
  const pendingReaderSaves = new Set<string>()
  const changedReaderSessions = new Set<string>()
  const timedStoreWork = (
    step: string,
    sessionId: string,
    incarnation: string | (() => string | undefined)
  ) => storeWork(options.report, step, sessionId, incarnation)
  const measureMessagePage = (
    view: ReturnType<KeeperHost['historySnapshot']>,
    started: { wall: number; clock: number }
  ) => {
    const timing = timedStoreWork(
      'message-page',
      view.sessionId,
      view.tail.incarnation
    )
    const phases = {
      checkpoint: 0,
      suffixFold: 0,
      windowReplay: 0,
      historyPages: 0,
      schedulerYields: 0,
      delivery: 0
    }
    let current: keyof typeof phases | undefined
    let changedAt = started.clock
    const switchPhase = (next: typeof current) => {
      const now = performance.now()
      if (current !== undefined) phases[current] += now - changedAt
      current = next
      changedAt = now
    }
    const begin = (phase: keyof typeof phases) => {
      const previous = current
      switchPhase(phase)
      return () => switchPhase(previous)
    }
    let rowsWalked = 0
    let handBacks = 0
    let longestHandBack = 0
    let fetchedPages = false
    return {
      view: {
        ...view,
        reading: foregroundRead(() => {
          const end = begin('schedulerYields')
          const from = performance.now()
          return () => {
            handBacks++
            longestHandBack = Math.max(
              longestHandBack,
              performance.now() - from
            )
            end()
          }
        }),
        measurePage: (
          next: Parameters<NonNullable<typeof view.measurePage>>[0]
        ) => {
          const end = begin('historyPages')
          const slice = timing?.start()
          fetchedPages = true
          try {
            const page = next()
            if (!page.done) rowsWalked += page.value.length
            return page
          } finally {
            slice?.end('historyPages')
            end()
          }
        }
      },
      begin,
      finish(path: 'prepared-index' | 'readRecent' | 'whole-walk') {
        const wallMs = performance.now() - started.clock
        if (wallMs < 500) return
        const reason = path === 'whole-walk' ? ' reason=no-checkpoint' : ''
        const split = Object.entries(phases)
          .filter(([phase]) => phase !== 'historyPages')
          .map(([phase, ms]) => `${phase}Ms=${ms.toFixed(1)}`)
          .join(' ')
        const accounted = Object.values(phases).reduce((sum, ms) => sum + ms, 0)
        timing?.finish(
          `wallMs=${wallMs.toFixed(1)} ${split} ` +
            (fetchedPages ? '' : 'historyPagesMs=0.0 ') +
            `otherMs=${Math.max(0, wallMs - accounted).toFixed(1)} ` +
            `path=${path}${reason} rowsWalked=${rowsWalked} ` +
            `handBacks=${handBacks} longestHandBackMs=${longestHandBack.toFixed(1)}`,
          { startedAt: started.wall, endedAt: Date.now(), elapsedMs: wallMs }
        )
      }
    }
  }
  const saveReader = (
    sessionId: string,
    tail: ReturnType<KeeperHost['readLiveHistory']>['tail'],
    project: Pick<
      ReturnType<typeof createSharedProjection>,
      'readerCheckpoint'
    >,
    anchor: import('../events/schema.js').SharedEntry | undefined,
    epoch: string,
    replaceInvalid = false
  ): void => {
    if (anchor === undefined || isRawSlot(anchor)) return
    const previous = savedReaderTails.get(sessionId)
    if (
      !replaceInvalid &&
      previous !== undefined &&
      previous.incarnation === tail.incarnation &&
      previous.position === tail.position &&
      previous.entry === tail.entry
    )
      return
    const timing = timedStoreWork(
      'reader-checkpoint',
      sessionId,
      tail.incarnation
    )
    const slice = timing?.start()
    try {
      const projection = project.readerCheckpoint(anchor)
      slice?.phase('guardClone')
      if (projection === undefined) return
      host.writeReaderCache(
        asId(sessionId),
        {
          version: readerCacheVersion,
          sessionId,
          tail,
          anchor,
          epoch,
          projection
        },
        replaceInvalid,
        slice
      )
      savedReaderTails.set(sessionId, tail)
    } catch (error) {
      try {
        options.report?.({
          message: `Could not save reader cache: ${String(error)}`
        })
      } catch {}
    } finally {
      slice?.end('storeWrite')
      timing?.finish()
    }
  }
  const savePendingReader = (sessionId: string): void => {
    if (phase !== 'open' || liveCatchUps.has(sessionId)) return
    if (
      !pendingReaderSaves.delete(sessionId) ||
      !changedReaderSessions.delete(sessionId)
    )
      return
    const current = liveReads.get(sessionId)
    if (current !== undefined)
      saveReader(
        sessionId,
        current.tail,
        current.project,
        current.anchor,
        current.epoch
      )
  }
  const rememberReaderTail = (
    sessionId: string,
    saved: ReturnType<KeeperHost['readLiveHistory']>['tail'],
    current: ReturnType<KeeperHost['readLiveHistory']>['tail']
  ): boolean => {
    if (
      saved.incarnation !== current.incarnation ||
      saved.position > current.position ||
      saved.entry > current.entry ||
      saved.entry - saved.position !== current.entry - current.position
    )
      return false
    savedReaderTails.set(sessionId, saved)
    return true
  }
  /**
   * Plays the session's log through the projection a page at a time, handing
   * each page's entries after `after` to `onEntries` and the event loop back
   * between pages. With `live`, it reads everything saved; otherwise only what
   * the session's snapshot expects, and a reader cache suffix serves `after`
   * when it can. `found` is false when `after` is not in the log.
   */
  type Entry = import('../events/schema.js').SharedEntry
  type Tail = ReturnType<KeeperHost['readLiveHistory']>['tail']
  const sequenceCapacity = (sessionId: string) =>
    new HyperFailure(
      'sequence-capacity',
      'This conversation exceeds the available sequence positions.',
      { sessionId }
    )
  const unreadable = (sessionId: string, cause: unknown) =>
    cause instanceof HistoryRewritten ||
    (cause instanceof HyperFailure &&
      (cause.kind === 'session-not-found' || cause.kind === 'cancelled'))
      ? cause
      : new HyperFailure('other', 'The session log could not be read.', {
          sessionId,
          cause
        })
  /**
   * Projects a snapshot's history a page at a time with `project`, from just
   * after `from` when given, handing each page's entries on and the event
   * loop back between pages. Returns the last entry projected.
   */
  const projectPages = async (
    sessionId: string,
    view: ReturnType<KeeperHost['historySnapshot']>,
    project: ReturnType<typeof createSharedProjection>,
    from: number | undefined,
    onEntries: (entries: Entry[]) => false | void | Promise<false | void>,
    observe?: (entries: readonly LogEntry[]) => void,
    types?: readonly Entry['type'][] | undefined,
    indexed?: { value: boolean } | undefined,
    canonical = true,
    beforeProject?: () => void,
    raw: HistoryRaw = true
  ): Promise<Entry | undefined> => {
    // A typed walk is only a whole read. A suffix continues a projection that
    // already saw every row, and an `after` anchor may be a type nobody asked
    // for, so both still read the whole log and filter afterwards.
    const typed =
      types !== undefined && from === undefined
        ? await host.historyPagesTyped(view, walkTypes(types), raw, true)
        : undefined
    if (typed !== undefined && indexed !== undefined) indexed.value = true
    const pages =
      typed ??
      host.historyPages(view, {
        raw,
        ...(from === undefined
          ? {}
          : { after: { entry: from, eventIndex: null } })
      })
    const { slice, away } = view.reading ?? foregroundRead()
    let last: Entry | undefined
    try {
      for (;;) {
        let entries: Entry[]
        try {
          const page = pages.next()
          if (page.done) break
          const history = {
            entries: page.value,
            historyRevision: view.historyRevision,
            definition: view.definition,
            resume: view.resume
          }
          beforeProject?.()
          entries = canonical
            ? [
                ...createSequencedProjection(() => project).iterate(
                  history,
                  observe
                )
              ]
            : project(history, true, observe)
        } catch (cause) {
          throw unreadable(sessionId, cause)
        }
        last = entries.at(-1) ?? last
        if (entries.length > 0) {
          const back = away()
          const more = await onEntries(entries)
          back()
          if (more === false) break
        }
        await slice()
      }
    } finally {
      // Ends the walk early too, which closes the store it holds open.
      pages.return(undefined)
    }
    return last
  }
  /**
   * Walks a message page's whole history for a session without a usable
   * index, handing the event loop back between rows. `consume` ends the walk
   * by returning false. Pages stay whole for the projection, whose approval
   * order depends on where a page ends.
   */
  const walkWhole = async (
    view: ReturnType<KeeperHost['historySnapshot']>,
    types: readonly Entry['type'][] | undefined,
    raw: HistoryRaw,
    consume: (entry: Entry) => boolean
  ): Promise<void> => {
    const { sessionId } = view
    const project = createSharedProjection(
      sessionId,
      nameModel,
      reportRejectedEvent
    )
    const { slice } = view.reading ?? foregroundRead()
    try {
      const pages =
        (types === undefined
          ? undefined
          : await host.historyPagesTyped(
              view,
              walkTypes(types),
              raw,
              true,
              true
            )) ?? host.historyPages(view, { raw, parts: true })
      for await (const entries of wholePages(pages, slice)) {
        const history = {
          entries,
          historyRevision: view.historyRevision,
          definition: view.definition,
          resume: view.resume
        }
        for (const entry of project.iterate(history, true))
          if (entry === undefined) await slice()
          else if (!consume(entry)) return
        await slice()
      }
    } catch (cause) {
      throw unreadable(sessionId, cause)
    }
  }
  /**
   * One message page or window. A rewrite of saved rows during the read
   * starts it again from a fresh snapshot, before anything is delivered.
   */
  const readMessagePage = async (
    input: Parameters<SessionManager['read']>[0],
    indexed: Omit<Parameters<SessionManager['read']>[0], 'after' | 'before'> & {
      after?: string | null
      before?: string
    },
    count: number,
    first: ReturnType<KeeperHost['historySnapshot']>,
    pageStarted: { wall: number; clock: number } | undefined,
    onEntry: (entry: SharedEntry) => void | Promise<void>
  ) => {
    const id = first.sessionId
    for (let view = first; ; view = host.historySnapshot(id)) {
      const measured =
        pageStarted === undefined
          ? undefined
          : measureMessagePage(view, pageStarted)
      const pageView = measured?.view ?? {
        ...view,
        reading: foregroundRead()
      }
      let path: 'prepared-index' | 'readRecent' | 'whole-walk' =
        'prepared-index'
      let part:
        | (NonNullable<ReturnType<typeof recentPart<SharedEntry>>> & {
            through?: number
          })
        | null
        | undefined
      try {
        try {
          part = await messageTail.readPrepared(
            pageView,
            count,
            indexed,
            measured?.begin
          )
        } catch (error) {
          if (!(error instanceof UnreadableMessageTail)) throw error
          part = null
        }
        if (part === null || (part !== undefined && part.through === undefined))
          messageTail.firstUse(id)
        if (part === null) {
          const endReplay = measured?.begin('windowReplay')
          try {
            // A short session folds quickly while the tail index catches up.
            path = 'readRecent'
            part =
              indexed.raw || indexed.types !== undefined
                ? undefined
                : await readRecent(
                    host,
                    pageView,
                    count,
                    indexed,
                    nameModel,
                    reportRejectedEvent
                  )
            if (part === undefined) {
              path = 'whole-walk'
              part = await readRecentWindow<Entry>(
                count,
                indexed,
                async consume => {
                  await walkWhole(
                    pageView,
                    indexed.types,
                    indexed.raw === true ? true : 'slots',
                    entry => !deliversEntry(entry, input) || consume(entry)
                  )
                  return true
                }
              )
            }
          } finally {
            endReplay?.()
          }
        }
        if (host.historyEpoch(id) !== view.epoch) throw new HistoryRewritten(id)
      } catch (error) {
        if (!(error instanceof HistoryRewritten)) throw error
        await pageView.reading.slice()
        continue
      }
      if (part === undefined)
        throw new HyperFailure(
          'invalid-request',
          'That message id is not in this session.',
          { sessionId: input.sessionId }
        )
      const endDelivery = measured?.begin('delivery')
      const { slice, away } = pageView.reading
      for (const entry of part.entries) {
        const back = away()
        await onEntry(entry)
        back()
        await slice()
      }
      endDelivery?.()
      measured?.finish(path)
      return {
        older: part.older,
        newer: part.newer,
        historyVersion: view.version,
        activeFrom: activeFromOf(view.compactions),
        epoch: view.epoch,
        ...(part.through === undefined ? {} : { through: part.through })
      }
    }
  }
  /** Hands on only the entries after `after`; `found` turns true once it has passed. */
  const afterAnchor = (
    after: string | null,
    onEntries: (entries: Entry[]) => void | Promise<void>
  ) => {
    const state = { found: after === null }
    const handle = (entries: Entry[]) => {
      if (!state.found) {
        const anchor = entries.findIndex(entry => entry.id === after)
        if (anchor < 0) return
        state.found = true
        entries = entries.slice(anchor + 1)
      }
      if (entries.length > 0) return onEntries(entries)
    }
    return { state, handle }
  }
  /**
   * Plays the session's log through the projection a page at a time, handing
   * each page's entries after `after` to `onEntries`. With `live`, it reads
   * everything saved; otherwise only what the session's snapshot expects, and
   * a reader cache suffix serves `after` when it can. `found` is false when
   * `after` is not in the log.
   */
  const sequenceCheckpoint = async (
    view: ReturnType<KeeperHost['historySnapshot']>,
    seq: number
  ) => {
    const row = Math.floor(seq / sequenceStride)
    const through = rowEndSequence(row) === seq ? row : Math.max(0, row - 1)
    const saved = host.readReaderCache(view.sessionId)
    let candidate =
      saved?.epoch === view.epoch &&
      saved.tail.entry <= through &&
      rememberReaderTail(view.sessionId, saved.tail, view.tail)
        ? {
            row: saved.tail.entry,
            projection: saved.projection,
            lastSeq: saved.anchor.seq,
            lastEntryId: saved.anchor.id,
            anchor: saved.anchor as Entry | undefined
          }
        : undefined
    const warm = sequenceHeads.get(view.sessionId)
    if (
      warm?.view.epoch === view.epoch &&
      warm.view.historyRevision > (candidate?.row ?? 0) &&
      warm.view.historyRevision <= through &&
      warm.anchor !== undefined
    ) {
      const projection = warm.project.readerCheckpoint(warm.anchor)
      if (projection !== undefined)
        candidate = {
          row: warm.view.historyRevision,
          projection,
          lastSeq: warm.anchor.seq,
          lastEntryId: warm.anchor.id,
          anchor: warm.anchor
        }
    }
    if ((candidate?.row ?? 0) === through) return candidate
    const { turn } = view.reading ?? foregroundRead()
    try {
      await messageTail.awaitFile(view.sessionId)
      const point = await host.withRecentReader(view.sessionId, async index => {
        const store = index.readable()
        if (!store.hasHead()) return undefined
        let head: ReturnType<typeof store.head>
        try {
          head = await store.readHead(admitRead, turn)
        } catch (error) {
          if (!(error instanceof UnreadableMessageTail)) throw error
        }
        return head?.epoch === view.epoch &&
          head.sequence?.overflow === false &&
          head.cursor <= through
          ? head
          : store.checkpointAtOrBefore(
              through,
              view.epoch,
              candidate?.row ?? 0,
              admitRead,
              turn
            )
      })
      if (
        point?.epoch === view.epoch &&
        point.sequence !== undefined &&
        point.cursor > (candidate?.row ?? 0)
      )
        return {
          row: point.cursor,
          projection: point.checkpoint,
          lastSeq: point.sequence.lastSeq ?? undefined,
          lastEntryId: point.sequence.lastEntryId,
          anchor: undefined
        }
    } catch (error) {
      if (error instanceof HyperFailure && error.kind === 'cancelled')
        throw error
      // A derived index can be absent or unreadable. The history is authoritative.
    }
    return candidate
  }

  const replay = async (
    sessionId: string,
    input: {
      after: string | null
      live?: boolean
      afterSequence?: number
      canonical?: boolean
      raw?: boolean
      types?: readonly Entry['type'][]
    },
    onEntries: (entries: Entry[]) => void | Promise<void>,
    pinned?: ReturnType<KeeperHost['historySnapshot']>
  ): Promise<{
    epoch: string
    project: ReturnType<typeof createSharedProjection>
    tail: Tail
    found: boolean
    last: Entry | undefined
  }> => {
    const id = asId(sessionId)
    if (!hasSession(id)) history(sessionId)
    const { after } = input
    const raw = input.raw === false ? 'slots' : true
    let savedCache: ReturnType<KeeperHost['readReaderCache']>
    let view: ReturnType<KeeperHost['historySnapshot']>
    try {
      if (input.afterSequence === undefined)
        savedCache = host.readReaderCache(id)
      if (pinned !== undefined) view = pinned
      else if (input.canonical === false && !input.live) {
        const snapshot = host.sessionSnapshot({ sessionId: id })
        view = host.historySnapshot(id, snapshot.expected.historyRevision)
        if (view.tail.incarnation !== snapshot.historyTail.incarnation)
          return replay(sessionId, input, onEntries)
      } else {
        view = host.historySnapshot(id)
      }
      if (savedCache?.epoch === view.epoch && !input.live)
        rememberReaderTail(sessionId, savedCache.tail, view.tail)
    } catch (cause) {
      throw unreadable(sessionId, cause)
    }
    view = { ...view, reading: foregroundRead() }
    const saved = savedCache
    const current = view.tail
    if (input.afterSequence !== undefined) {
      const saved = await sequenceCheckpoint(view, input.afterSequence)
      const project = createSharedProjection(
        sessionId,
        nameModel,
        reportRejectedEvent,
        undefined,
        saved?.projection,
        true
      )
      const last = await projectPages(
        sessionId,
        view,
        project,
        saved?.row,
        onEntries
      )
      return {
        epoch: view.epoch,
        project,
        tail: current,
        found: true,
        last: last ?? saved?.anchor
      }
    }
    const trySuffix = async (
      from: number,
      checkpoint: Parameters<typeof createSharedProjection>[4],
      anchor?: Entry,
      takeCheckpoint = false,
      indexedAnchor = false
    ) => {
      if (
        after === null ||
        (!indexedAnchor &&
          anchor?.id !== after &&
          (view.through ?? view.historyRevision) - from > maxEntrySeekRows)
      )
        return undefined
      let cutoff = anchor?.id === after ? 0 : undefined
      let seen = 0
      try {
        // An ordinal includes filtered entries and remains stable across
        // both folds of this snapshot. Keep no copy of the emitted suffix.
        await projectPages(
          sessionId,
          view,
          createSharedProjection(
            sessionId,
            undefined,
            undefined,
            undefined,
            checkpoint
          ),
          from,
          entries => {
            const match = entries.findLastIndex(entry => entry.id === after)
            if (match >= 0) cutoff = seen + match + 1
            seen += entries.length
          },
          undefined,
          undefined,
          undefined,
          input.canonical,
          undefined,
          raw
        )
      } catch (error) {
        if (
          error instanceof HyperFailure &&
          (error.kind === 'session-not-found' || error.kind === 'cancelled')
        )
          throw error
        return undefined
      }
      if (cutoff === undefined) return undefined
      if (host.historyEpoch(id) !== view.epoch)
        throw new HyperFailure(
          'other',
          'The conversation changed during the read.',
          { sessionId }
        )

      const project = createSharedProjection(
        sessionId,
        nameModel,
        reportRejectedEvent,
        undefined,
        checkpoint,
        takeCheckpoint
      )
      const delivery = { ...input, raw: input.raw !== false }
      let skip = cutoff
      const last = await projectPages(
        sessionId,
        view,
        project,
        from,
        entries => {
          const drop = Math.min(skip, entries.length)
          skip -= drop
          entries = entries.slice(drop)
          if (input.types !== undefined || input.raw === false)
            entries = entries.filter(entry => deliversEntry(entry, delivery))
          if (entries.length > 0) return onEntries(entries)
        },
        undefined,
        undefined,
        undefined,
        input.canonical,
        undefined,
        raw
      )
      return {
        project,
        epoch: view.epoch,
        tail: current,
        found: true,
        last: last ?? anchor
      }
    }
    if (after !== null && !input.live) {
      // An indexed occurrence can be newer than the exact reader anchor.
      // Only prefer the index if it can start later in that case.
      const compatible =
        saved?.epoch === view.epoch &&
        saved.tail.incarnation === current.incarnation &&
        saved.tail.entry <= (view.through ?? view.historyRevision) &&
        saved.tail.position <= current.position &&
        saved.tail.entry - saved.tail.position ===
          current.entry - current.position
          ? saved
          : undefined
      let searchedFrom: number | undefined
      const exact = compatible?.anchor.id === after ? compatible : undefined
      let seek: Awaited<ReturnType<typeof messageTail.seekCheckpoint>>
      try {
        seek = await messageTail.seekCheckpoint(view, after, exact?.tail.entry)
      } catch (error) {
        if (error instanceof HyperFailure && error.kind === 'cancelled')
          throw error
        // A derived checkpoint can be unavailable or unreadable.
      }
      if (seek !== undefined) {
        const { point } = seek
        const match = await trySuffix(
          point.cursor,
          point.checkpoint,
          undefined,
          true,
          seek.indexed
        )
        if (match !== undefined) return match
        searchedFrom = point.cursor
      }
      if (
        compatible !== undefined &&
        (exact !== undefined ||
          searchedFrom === undefined ||
          compatible.tail.entry < searchedFrom)
      ) {
        const match = await trySuffix(
          compatible.tail.entry,
          compatible.projection,
          compatible.anchor
        )
        if (match !== undefined) return match
      }
    }
    const project = createSharedProjection(
      sessionId,
      nameModel,
      reportRejectedEvent
    )
    const anchored = afterAnchor(after, onEntries)
    // A live replay is shared with every subscriber and may be saved. It has
    // to be the whole log; each subscriber filters what it is handed. A
    // one-shot typed walk has not seen the rows it skipped, so that
    // projection must not be saved for a later whole read.
    const last = await projectPages(
      sessionId,
      view,
      project,
      undefined,
      anchored.handle,
      undefined,
      input.live === true || input.after !== null ? undefined : input.types,
      undefined,
      input.canonical,
      undefined,
      raw
    )
    const tail = view.tail
    if (input.live && savedCache?.epoch === view.epoch)
      rememberReaderTail(sessionId, savedCache.tail, tail)
    return {
      epoch: view.epoch,
      project,
      tail,
      found: anchored.state.found,
      last
    }
  }
  /**
   * Brings a private replay up to what is saved now, a page at a time. After
   * a replacement it replays the new log with a fresh projection and hands on
   * what follows `last`; undefined when `last` is gone from the new log.
   */
  const catchUp = async (
    sessionId: string,
    from: {
      epoch: string
      tail: Tail
      last: Entry | undefined
      project: ReturnType<typeof createSharedProjection>
    },
    onEntries: (entries: Entry[]) => void | Promise<void>
  ): Promise<typeof from | undefined> => {
    let view: ReturnType<KeeperHost['historySnapshot']>
    try {
      view = host.historySnapshot(asId(sessionId))
    } catch (cause) {
      throw unreadable(sessionId, cause)
    }
    if (
      view.epoch === from.epoch &&
      view.tail.incarnation === from.tail.incarnation
    ) {
      if (view.tail.entry <= from.tail.entry) return from
      const last = await projectPages(
        sessionId,
        view,
        from.project,
        from.tail.entry,
        onEntries
      )
      return {
        epoch: view.epoch,
        tail: view.tail,
        last: last ?? from.last,
        project: from.project
      }
    }
    const project = createSharedProjection(
      sessionId,
      nameModel,
      reportRejectedEvent
    )
    const resumed = afterAnchor(from.last?.id ?? null, onEntries)
    const last = await projectPages(
      sessionId,
      view,
      project,
      undefined,
      resumed.handle
    )
    return resumed.state.found
      ? { epoch: view.epoch, tail: view.tail, last: last ?? from.last, project }
      : undefined
  }
  const primeEndWatch = async (
    view: ReturnType<KeeperHost['historySnapshot']>,
    through: number,
    beforeProject: () => void
  ) => {
    const id = view.sessionId
    const seq = rowEndSequence(through)
    if (seq === undefined) throw sequenceCapacity(id)
    const saved = await sequenceCheckpoint(view, seq)
    const after = saved?.row ?? 0
    const project = createSharedProjection(
      id,
      nameModel,
      reportRejectedEvent,
      undefined,
      saved?.projection,
      true
    )
    if (after === through) return project
    const canonical = createSequencedProjection(() => project)
    const slice = timeSlice()
    for (const entries of host.historyPages(
      { ...view, through },
      { after: { entry: after, eventIndex: null }, raw: 'slots' }
    )) {
      if (phase === 'detached' || phase === 'closed')
        throw new HyperFailure('cancelled', 'The data folder was released.')
      beforeProject()
      for (const _ of canonical.iterate({ ...view, entries })) {
        // Older released entries have already been covered by admission.
      }
      await slice()
    }
    return project
  }

  const restoreRawSlot = (id: SessionId, entry: Entry): Entry => {
    if (!isRawSlot(entry)) return entry
    const {
      [rawSlot]: { row, offset },
      frame: _,
      seq,
      ...visible
    } = entry
    if (row.frames === undefined) {
      const view = host.historySnapshot(id, row.position)
      if (row.epoch !== undefined && row.epoch !== view.epoch)
        throw new HyperFailure(
          'other',
          'A held raw entry changed before delivery.',
          { sessionId: id }
        )
      const pages = host.historyPages(view, {
        after: { entry: row.position - 1, eventIndex: null },
        raw: true
      })
      for (const entries of pages) {
        const source = entries.find(item => item.cursor.entry === row.position)
        if (source?.type !== 'batch') continue
        const current = source.batch.raw[offset]
        if (
          current === undefined ||
          eventId(`${source.incarnation}/raw/${current.key}`) !== entry.id
        )
          break
        row.frames = source.batch.raw
        break
      }
    }
    const frame = row.frames?.[offset]
    if (frame === undefined)
      throw new HyperFailure('other', 'A held raw entry could not be read.', {
        sessionId: id
      })
    return {
      ...visible,
      at: frame.at,
      ...(frame.label === undefined ? {} : { label: frame.label }),
      frame: frame.frame,
      ...(seq === undefined ? {} : { seq })
    }
  }

  /**
   * Brings the shared live state up to what is saved now a page at a time:
   * after a replacement with a fresh projection, handing listeners only what
   * follows their anchor; otherwise from its tail. The queue state of a new
   * incarnation is folded aside and swapped in whole at the end, so routing
   * never sees part of it. Commits made meanwhile are published after. A
   * catch-up that fails once it has projected a page drops the shared state
   * and its listeners, never retrying from the old tail, so nothing is fed
   * or delivered twice.
   */
  const catchUpLive = (
    sessionId: string,
    state?: NonNullable<ReturnType<typeof liveReads.get>>
  ): void => {
    const listenersOf = () => subscriptions.get(sessionId) ?? new Set()
    let projected = false
    const dropListeners = () => {
      for (const listener of [...listenersOf()]) {
        try {
          listener.protocolError()
        } catch (error) {
          try {
            options.report?.({
              message: error instanceof Error ? error.message : String(error)
            })
          } catch {}
        }
      }
    }
    // Register the catch-up before the first page can advance the shared
    // projection or invoke a subscriber.
    const run = Promise.resolve().then(async () => {
      if (state === undefined && listenersOf().size === 0) return
      const view = host.historySnapshot(asId(sessionId))
      let admission: number | undefined
      if (state === undefined) {
        for (const listener of listenersOf()) {
          const end = endAdmissions.get(listener)
          if (end === undefined || end.epoch !== view.epoch) continue
          const row = Math.floor(end.seq / sequenceStride)
          admission = Math.min(admission ?? row, row)
        }
      }
      const reset =
        state === undefined ||
        view.epoch !== state.epoch ||
        view.tail.incarnation !== state.tail.incarnation
      const previous = reset ? undefined : state
      const queue =
        reset && admission === undefined ? initialObservedQueue() : undefined
      const openedQueue =
        admission === undefined
          ? undefined
          : host.sessionSnapshot({ sessionId: view.sessionId }).summary
              .observedQueue
      const project =
        admission === undefined
          ? (previous?.project ??
            createSharedProjection(sessionId, nameModel, reportRejectedEvent))
          : await primeEndWatch(view, admission, () => {
              projected = true
            })
      let completed = false
      const anchored = afterAnchor(
        reset ? (state?.anchor?.id ?? null) : null,
        entries => {
          if (entries.some(entry => entry.type === 'turn.completed'))
            completed = true
          for (const listener of listenersOf()) listener.push(entries)
        }
      )
      const last = await projectPages(
        sessionId,
        view,
        project,
        admission ?? previous?.tail.entry,
        entries => {
          if (phase !== 'open')
            throw new HyperFailure('cancelled', 'The data folder was released.')
          return anchored.handle(entries)
        },
        entries => {
          if (admission !== undefined) return
          if (queue === undefined) routing.observe(sessionId, entries)
          else for (const entry of entries) observeQueueEntry(queue, entry)
        },
        undefined,
        undefined,
        true,
        () => {
          projected = true
        }
      )
      if (!anchored.state.found) {
        liveReads.delete(sessionId)
        dropListeners()
        return
      }
      if (admission !== undefined)
        routing.restoreObserved(sessionId, openedQueue)
      else if (queue !== undefined) routing.restoreObserved(sessionId, queue)
      const anchor = last ?? previous?.anchor
      liveReads.set(sessionId, {
        epoch: view.epoch,
        tail: view.tail,
        project,
        anchor
      })
      if (completed && phase === 'open') pendingReaderSaves.add(sessionId)
    })
    const done = run.then(
      () => {
        if (liveCatchUps.get(sessionId) === done) liveCatchUps.delete(sessionId)
        savePendingReader(sessionId)
        if (phase === 'open' && known.has(sessionId)) publish(sessionId)
      },
      error => {
        if (liveCatchUps.get(sessionId) === done) liveCatchUps.delete(sessionId)
        const cancelled =
          error instanceof HyperFailure && error.kind === 'cancelled'
        if (!cancelled)
          try {
            options.report?.({
              message: error instanceof Error ? error.message : String(error),
              sessionId
            })
          } catch {}
        // Before any page, nothing changed: the next commit tries again.
        if (!projected) {
          savePendingReader(sessionId)
          return
        }
        // After one, the projection, routing and listeners are partway: the
        // shared state goes, routing takes the store's own queue, and the
        // listeners end (as when their anchor is gone) rather than get pages
        // twice.
        liveReads.delete(sessionId)
        pendingReaderSaves.delete(sessionId)
        if (phase === 'detached' || phase === 'closed') return
        try {
          routing.restoreObserved(
            sessionId,
            host.sessionSnapshot({ sessionId: asId(sessionId) }).summary
              .observedQueue
          )
        } catch {}
        dropListeners()
      }
    )
    liveCatchUps.set(sessionId, done)
  }
  const advanceHistory = (
    sessionId: string,
    through?: number,
    timing?: {
      slice: StoreSlice
      incarnation: (incarnation: string) => void
    }
  ): boolean => {
    // A paged catch-up owns the shared projection until it installs the
    // cursor that goes with it. It publishes again when it is done.
    if (liveCatchUps.has(sessionId)) return through === undefined
    const listeners = subscriptions.get(sessionId)
    const id = asId(sessionId)
    const head = listeners?.size ? host.historySequenceHead(id) : undefined
    for (const listener of listeners ?? []) {
      const admission = endAdmissions.get(listener)
      if (admission !== undefined && admission.epoch !== head?.epoch)
        listener.drop?.('epoch-changed')
    }
    if (head === undefined || listeners === undefined || listeners.size === 0) {
      const snapshot = host.sessionSnapshot({ sessionId: id })
      timing?.incarnation(snapshot.definition.incarnation)
      timing?.slice.phase('queueSnapshot')
      routing.restoreObserved(sessionId, snapshot.summary.observedQueue)
      liveReads.delete(sessionId)
      return true
    }
    const state = liveReads.get(sessionId)
    const epoch = head.epoch
    if (state === undefined) {
      // An end watch registers without seeding the live fold. Wait for a
      // commit past admission, then resume projection in yielded pages.
      const at = rowEndSequence(head.tail.entry)
      if (
        at !== undefined &&
        [...listeners].every(
          listener => (endAdmissions.get(listener)?.seq ?? -1) >= at
        )
      )
        return true
      catchUpLive(sessionId)
      return through === undefined
    }
    if (state.epoch !== epoch) {
      catchUpLive(sessionId, state)
      return through === undefined
    }
    // At most a page on the same incarnation is read here; a replacement or a
    // longer backlog is caught up a page at a time, never in one call.
    const near = host.readLiveHistoryNear(id, state.tail, pageRows, true)
    timing?.slice.phase('subscriberHistory')
    if (near === undefined) {
      catchUpLive(sessionId, state)
      return through === undefined
    }
    timing?.incarnation(near.tail.incarnation)
    const read = near
    const entries =
      through === undefined
        ? read.entries
        : read.entries.filter(row => row.cursor.entry <= through)
    const omitted = read.entries.length - entries.length
    const update =
      omitted === 0
        ? read
        : {
            ...read,
            entries,
            historyRevision: read.historyRevision - omitted,
            tail: {
              ...read.tail,
              entry: read.tail.entry - omitted,
              position: read.tail.position - omitted
            }
          }
    const project =
      state === undefined || update.reset
        ? createSharedProjection(sessionId, nameModel, reportRejectedEvent)
        : state.project
    const observed: LogEntry[] = []
    const replay = [
      ...createSequencedProjection(() => project).iterate(update, entries => {
        for (const entry of entries) observed.push(entry)
      })
    ]
    routing.observe(sessionId, observed, update.reset)
    const previous =
      update.reset && state?.anchor !== undefined
        ? replay.findLastIndex(entry => entry.id === state.anchor?.id)
        : -1
    if (update.reset && state?.anchor !== undefined && previous < 0) {
      liveReads.delete(sessionId)
      for (const listener of [...listeners]) {
        try {
          listener.protocolError()
        } catch (error) {
          try {
            options.report?.({
              message: error instanceof Error ? error.message : String(error)
            })
          } catch {}
        }
      }
      return true
    }
    timing?.slice.phase('subscriberProjection')
    const projected = previous < 0 ? replay : replay.slice(previous + 1)
    const anchor = replay.at(-1) ?? (update.reset ? undefined : state?.anchor)
    liveReads.set(sessionId, { epoch, tail: update.tail, project, anchor })
    for (const listener of listeners ?? []) listener.push(projected)
    if (
      phase === 'open' &&
      projected.some(entry => entry.type === 'turn.completed') &&
      !pendingReaderSaves.has(sessionId)
    ) {
      pendingReaderSaves.add(sessionId)
      setImmediate(() => savePendingReader(sessionId))
    }
    return true
  }
  type SequenceHead = {
    view: ReturnType<KeeperHost['historySnapshot']>
    project: ReturnType<typeof createSequencedProjection>
    turn?: Entry
    anchor?: Entry
  }
  const sequenceHeads = new Map<string, SequenceHead>()
  // A continuation owns a small, drained release row and its fold, without
  // the generators for the saved row or the SQLite walk.
  const continuationBytes = 512 * 1024
  type PositionContinuation = {
    epoch: string
    version: ReturnType<KeeperHost['historySnapshot']>['version']
    through: number
    raw: boolean
    types: readonly Entry['type'][] | undefined
    project: SequenceHead['project']
    row: number
    entries: readonly Entry[]
    turn: Entry | undefined
  }
  const positionContinuations = new Map<string, PositionContinuation>()
  const legacyLastTurns = new Map<
    SessionId,
    {
      epoch: string
      turnId: string
      entry: ReturnType<KeeperHost['lastTurn']>
    }
  >()
  const dirtyHeads = new Set<SessionId>()
  let advancingHeads = false
  const advanceSequenceHeadLater = (id: SessionId): void => {
    dirtyHeads.add(id)
    if (advancingHeads) return
    advancingHeads = true
    void backgroundTurn().then(async () => {
      try {
        for (const id of dirtyHeads) {
          dirtyHeads.delete(id)
          if (phase !== 'open' || !known.has(id)) continue
          const previous = sequenceHeads.get(id)
          if (previous?.anchor === undefined) continue
          const view = host.extendHistorySnapshot(previous.view)
          if (
            view === undefined ||
            view.historyRevision - previous.view.historyRevision >
              pageRows * 4 ||
            rowEndSequence(view.historyRevision) === undefined
          )
            continue
          const saved = previous.project.readerCheckpoint(previous.anchor)
          if (saved === undefined) continue
          const project = createSequencedProjection(
            checkpoint =>
              createSharedProjection(
                id,
                nameModel,
                reportRejectedEvent,
                undefined,
                checkpoint
              ),
            { ...previous.project.position(), projection: saved }
          )
          let turn = previous.turn
          let anchor = previous.anchor
          for (const entries of host.historyPages(view, {
            raw: 'slots',
            after: { entry: previous.view.historyRevision, eventIndex: null }
          })) {
            for (const entry of project.iterate({ ...view, entries })) {
              anchor = entry
              if (entry.type === 'turn.completed') turn = entry
            }
            await backgroundTurn()
          }
          if (
            phase === 'open' &&
            sequenceHeads.get(id) === previous &&
            host.historyEpoch(id) === view.epoch
          )
            sequenceHeads.set(id, {
              view,
              project,
              anchor,
              ...(turn === undefined ? {} : { turn })
            })
        }
      } catch (error) {
        report(`Could not read the last sequence position: ${String(error)}`)
      } finally {
        advancingHeads = false
        const next = dirtyHeads.values().next()
        if (!next.done) advanceSequenceHeadLater(next.value)
      }
    })
  }
  const changedHistory = new Set<string>()
  const publish = (sessionId: string): void => {
    const committed = changedHistory.delete(sessionId)
    if (committed && subscriptions.has(sessionId))
      changedReaderSessions.add(sessionId)
    let incarnation: string | undefined =
      liveReads.get(sessionId)?.tail.incarnation
    const timing = timedStoreWork('publish', sessionId, () => incarnation)
    const slice = timing?.start()
    try {
      advanceHistory(
        sessionId,
        undefined,
        slice === undefined
          ? undefined
          : {
              slice,
              incarnation: value => {
                incarnation = value
              }
            }
      )
      slice?.phase('subscriberFanOut')
      routing.wake(sessionId)
    } finally {
      slice?.end('routingWake')
      timing?.finish()
    }
    if (committed && !opening && phase === 'open') {
      positionContinuations.delete(sessionId)
      messageTail.committed(asId(sessionId))
      if (sequenceHeads.has(sessionId))
        advanceSequenceHeadLater(asId(sessionId))
    }
  }
  const publishLater = (sessionId: string): void => {
    pendingCommits.add(sessionId)
    if (broadcasting) return
    broadcasting = true
    queueMicrotask(() => {
      broadcasting = false
      for (const id of pendingCommits) {
        if (!known.has(id)) continue
        pendingCommits.delete(id)
        try {
          publish(id)
        } catch (error) {
          options.report?.({
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
    })
  }
  const save = (sessionId: string, entry: LogEntry): void => {
    host.appendHistory({
      sessionId: asId(sessionId),
      operationId: entry.id,
      entries: [entry as JsonValue]
    })
  }
  const append = (sessionId: string, entry: LogEntry): void => {
    save(sessionId, entry)
    if (!opening) {
      changedHistory.add(sessionId)
      publish(sessionId)
    }
  }
  const closeApproval = (
    sessionId: string,
    id: RequestId,
    how:
      | Parameters<NonNullable<KeeperHostOptions['onRequestClosed']>>[2]
      | 'disconnect'
      | 'not-delivered'
      | 'stop'
  ): void => {
    const attempt = approvals.get(id)
    const saved = host.approvalEvents(asId(sessionId), id)
    const entries = indexedEntries(asId(sessionId), saved, true)
    const unreadableClose = saved.find(
      value =>
        savedApprovalFact(value)?.type === 'approval.resolved' &&
        !logEntrySchema.safeParse(value).success
    )
    if (unreadableClose !== undefined) {
      attempt?.result.reject(
        new HyperFailure(
          'other',
          'The saved approval resolution could not be read.',
          { sessionId, raw: unreadableClose }
        )
      )
      return
    }
    const requested = entries.find(
      entry => entry.type === 'approval.requested' && entry.approvalId === id
    )
    if (requested?.type !== 'approval.requested') return
    if (
      requested.turnId === undefined &&
      (how === 'turn-ended' || how === 'stop')
    )
      return
    const intent = entries.findLast(
      entry =>
        entry.type === 'command' &&
        entry.command === 'approve' &&
        entry.state === 'intent' &&
        entry.approvalId === id
    )
    const restoredChoice =
      intent?.type === 'command' &&
      intent.command === 'approve' &&
      intent.state === 'intent'
        ? requested.choices.find(choice => choice.id === intent.choiceId)
        : undefined
    const choice = attempt?.choice ?? restoredChoice
    const note =
      attempt?.note ??
      (intent?.type === 'command' &&
      intent.command === 'approve' &&
      intent.state === 'intent'
        ? intent.note
        : undefined)
    const content =
      attempt?.content ??
      (intent?.type === 'command' &&
      intent.command === 'approve' &&
      intent.state === 'intent'
        ? intent.content
        : undefined)
    const response =
      attempt?.response ??
      (intent?.type === 'command' &&
        intent.command === 'approve' &&
        intent.state === 'intent' &&
        intent.response !== undefined)
    const previous = entries.findLast(
      entry => entry.type === 'approval.resolved' && entry.approvalId === id
    )
    if (previous?.type === 'approval.resolved') {
      attempt?.result.resolve(previous.outcome)
      return
    }
    const fields =
      how === 'answered' && response
        ? { outcome: 'responded' }
        : how === 'answered' && choice !== undefined
          ? choice.effect === 'cancel'
            ? { outcome: 'cancelled', by: 'choice', choiceId: choice.id }
            : choice.effect === 'decline'
              ? {
                  outcome: 'declined',
                  choiceId: choice.id,
                  ...(note === undefined ? {} : { note })
                }
              : {
                  outcome: 'approved',
                  choiceId: choice.id,
                  ...(content === undefined ? {} : { content })
                }
          : how === 'turn-ended' || how === 'stop'
            ? { outcome: 'cancelled', by: how === 'stop' ? 'stop' : 'turn-end' }
            : how === 'not-delivered'
              ? { outcome: 'disconnected' }
              : choice !== undefined
                ? { outcome: 'unknown', choiceId: choice.id }
                : response
                  ? { outcome: 'unknown', responseGiven: true }
                  : how === 'disconnect'
                    ? { outcome: 'disconnected' }
                    : { outcome: 'withdrawn' }
    const entry = makeEntry(
      sessionId,
      {
        type: 'approval.resolved',
        approvalId: id,
        ...(requested.turnId === undefined ? {} : { turnId: requested.turnId }),
        ...(requested.helperId === undefined
          ? {}
          : { helperId: requested.helperId }),
        ...fields
      },
      eventId(`approval/resolved/${id}`)
    )
    append(sessionId, entry)
    if (entry.type === 'approval.resolved')
      attempt?.result.resolve(entry.outcome)
  }
  const atOpen = createLeftAtOpen()
  const rememberLastTurn = (sessionId: SessionId) => {
    atOpen.remember(
      sessionId,
      host.sessionSnapshot({ sessionId }).summary.leftAtOpen
    )
  }
  type HistorySummary = ReturnType<KeeperHost['sessionSnapshot']>['summary']
  /** Open approvals the harness waits on, and those it doesn't (`blocking: false`). */
  const approvalLists = (approvals: HistorySummary['openApprovals']) => {
    const all = [...(approvals ?? [])]
    return {
      openApprovalIds: all.flatMap(([id, open]) =>
        open.blocking === false ? [] : [id]
      ),
      openNonBlockingApprovalIds: all.flatMap(([id, open]) =>
        open.blocking === false ? [id] : []
      )
    }
  }
  const openedSummaries = new Map<SessionId, HistorySummary>()
  const recoverApprovals = async (
    id: SessionId,
    gone = false,
    summary = host.sessionSnapshot({ sessionId: id }).summary
  ) => {
    const approvals = summary.openApprovals
    for (const [approvalId, { turnEnded }] of approvals ?? []) {
      if (!gone && pending.get(id)?.has(approvalId as RequestId)) continue
      const entries = indexedEntries(
        id,
        host.approvalEvents(id, approvalId),
        true
      )
      const entry = entries.find(item => item.type === 'approval.requested')
      if (entry?.type !== 'approval.requested') continue
      const answer = entries.findLast(
        item =>
          item.type === 'command' &&
          item.command === 'approve' &&
          item.state === 'intent' &&
          item.approvalId === entry.approvalId
      )
      const receipt =
        answer?.type === 'command'
          ? await host.answerReceipt(id, answer.commandId)
          : null
      closeApproval(
        id,
        entry.approvalId as RequestId,
        gone
          ? answer?.type === 'command' &&
            (await host.wasNotSubmitted(id, answer.commandId))
            ? 'not-delivered'
            : 'disconnect'
          : receipt?.disposition === 'accepted'
            ? 'answered'
            : turnEnded
              ? 'turn-ended'
              : 'disconnect'
      )
    }
  }
  const recordFailure: NonNullable<
    Parameters<typeof createKeeperHost>[0]['onFailure']
  > = (sessionId, failure, context) => {
    failed.set(sessionId, { failure, options: context.options })
    options.report?.({
      message: failure.message,
      sessionId,
      ...(context.provider === undefined ? {} : { provider: context.provider }),
      error: 'error' in context ? context.error : failure
    })
  }
  const startupRecovery = new Map<SessionId, Promise<void>>()
  const recoveryReady = Promise.withResolvers<void>()
  const waitForStartupRecovery = (sessionId: SessionId) =>
    startupRecovery.get(sessionId)
  const host: KeeperHost = createKeeperHost({
    directory: dataDirectory,
    startupRecovery: waitForStartupRecovery,
    socketRoot: options.socketRoot,
    keeperBinary: options.keeperBinary,
    nodeBinary,
    providers: options.providers,
    ...(options.report === undefined ? {} : { report: options.report }),
    ...(toolRunner === undefined ? {} : { runTool: toolRunner }),
    onLive(sessionId) {
      failed.delete(sessionId)
      if (!opening) {
        known.add(sessionId)
        publishLater(sessionId)
      }
    },
    onStoppedSession(sessionId, summary) {
      openedSummaries.set(sessionId, summary)
    },
    onSteer: publishLater,
    onCommitActivity: id => messageTail.foreground(id),
    onCommit(sessionId, batch, harnessAdvanced) {
      changedHistory.add(sessionId)
      if (
        harnessAdvanced ||
        batch.ends.length > 0 ||
        batch.display.some(({ event }) => event.type === 'turn.completed')
      )
        routing.foldAdvanced(sessionId)
      publishLater(sessionId)
    },
    onRequest(sessionId, id, what, approval) {
      const requests =
        pending.get(sessionId) ?? new Map<RequestId, PendingRequest>()
      pending.set(sessionId, requests)
      requests.set(id, { id, what })
      if (what.kind !== 'approval' && what.kind !== 'question') return
      const stableId = eventId(`request/${id}`)
      const questionId = publicQuestionId({ id, what })
      try {
        if (
          host.hasHistoryEvent(asId(sessionId), stableId) ||
          (what.kind === 'question' &&
            host.hasQuestion(asId(sessionId), questionId))
        )
          return
      } catch (error) {
        report(`${sessionId}: ${String(error)}`, { sessionId, error })
        return
      }
      const value = what.kind === 'approval' ? what.subject : what.question
      const fields =
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? value
          : {}
      const entry = logEntrySchema.safeParse({
        ...fields,
        type: what.kind === 'approval' ? 'approval.requested' : 'question',
        ...(what.kind === 'approval' ? { approvalId: id } : { questionId }),
        ...(what.origin.turnId === null ? {} : { turnId: what.origin.turnId }),
        ...(!('helperId' in fields) && what.origin.helperId !== null
          ? { helperId: what.origin.helperId }
          : {}),
        sessionId,
        id: stableId,
        formatVersion: 1,
        at: approval?.at ?? Date.now()
      })
      if (entry.success) append(sessionId, entry.data)
    },
    onAnswerFailure(sessionId, commandId, failure) {
      const attempt = [...approvals.values()].find(
        current =>
          current.sessionId === sessionId && current.commandId === commandId
      )
      if (attempt === undefined) return
      attempt.failure = operationFailure(failure, {
        sessionId,
        cause: failure.detail ?? failure
      })
      attempt.result.reject(attempt.failure)
    },
    onRequestClosed(sessionId, id, how) {
      const request = pending.get(sessionId)?.get(id)
      pending.get(sessionId)?.delete(id)
      if (request?.what.kind === 'approval') {
        closeApproval(sessionId, id, how)
        routing.requestClosed(sessionId)
      } else if (request?.what.kind === 'question') {
        publishLater(sessionId)
        routing.requestClosed(sessionId)
      }
    },
    onFailure: recordFailure,
    async onAgentGone(sessionId, turnId, failure, summary, incarnation) {
      if (turnId !== null) routing.foldAdvanced(sessionId)
      await recoverApprovals(sessionId, true, summary)
      pending.delete(sessionId)
      if (failed.get(sessionId)?.failure.code !== 'store-migration-failed')
        failed.delete(sessionId)
      if (
        (summary.openTools?.size ?? 0) > 0 ||
        (summary.openCompactions?.size ?? 0) > 0
      ) {
        const projection = createHistoryProjection()
        projectHistory(sessionId, history(sessionId), projection)
        for (const tool of projection.tools.values())
          save(sessionId, stopOpenTool(tool, Date.now()))
        for (const attempt of projection.compactions.values())
          save(sessionId, interruptCompaction(attempt, Date.now()))
      }
      for (const [helperId, helperTurn] of summary.openHelpers ?? [])
        append(
          sessionId,
          makeEntry(sessionId, {
            type: 'helper.completed',
            helperId,
            outcome: 'stopped',
            ...(helperTurn === undefined ? {} : { turnId: helperTurn })
          })
        )
      if (turnId !== null && !host.hasCompletedTurn(sessionId, turnId)) {
        host.appendHistory({
          sessionId,
          operationId: eventId(`quit/${incarnation}/${turnId}`),
          entries: [{ kind: 'quit-turn', turnId }]
        })
        append(
          sessionId,
          makeEntry(sessionId, {
            type: 'turn.completed',
            turnId,
            ...(failure === undefined
              ? { outcome: 'stopped' }
              : {
                  outcome: 'failed',
                  error: failure.message,
                  failure: { ...failure, kind: 'provider-unavailable', turnId }
                })
          })
        )
        if (!opening) rememberLastTurn(sessionId)
      }
      publishLater(sessionId)
    }
  })
  const background =
    options.report === undefined
      ? undefined
      : createBackgroundWork({
          report: message => options.report?.({ message })
        })
  if (background !== undefined)
    startupPhases?.watchCatchUps(catchUp =>
      background.record(
        'startup-fold',
        { wallMs: catchUp.ms, rows: catchUp.rows, bytes: catchUp.bytes },
        catchUp.sessionId
      )
    )
  const messageTail = createMessageTail(
    host,
    nameModel,
    reportRejectedEvent,
    admitRead,
    (message, sessionId) => report(message, { sessionId }),
    options.report === undefined ? undefined : timedStoreWork,
    (id, epoch, canResume) => {
      const pending = positionContinuations.get(id)
      if (pending?.epoch === epoch && canResume(pending.through))
        positionContinuations.delete(id)
    },
    async (id, rebuild, checkBackground, checkpoint, forkCuts, ordinary) => {
      if (forkCuts.size > 0)
        await prepareForkIndex(host, id, checkBackground, forkCuts)
      if (ordinary)
        await extendTurnIndex(host, id, {
          name: nameModel,
          rebuild,
          checkBackground,
          repairRestoreIndex: true,
          checkpoint
        })
    },
    background
  )
  const savedSettings = (sessionId: string, value: unknown) => {
    if (value === undefined) return {}
    const parsed = settingsSchema.safeParse(value)
    if (parsed.success) return parsed.data
    reportRejectedEvent(
      `${sessionId}: Saved settings could not be read. ${parsed.error.message}`,
      `${sessionId}/settings`
    )
    return {}
  }

  const ids = async (): Promise<SessionId[]> => {
    const directory = join(dataDirectory, 'sessions')
    const endEntries = beginStartup('store-enumeration')
    let entries: Dirent<string>[]
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } finally {
      endEntries?.()
    }
    const diagnosticSession = (name: string) =>
      identifierSchema.safeParse(name).success ? { sessionId: name } : {}
    const sessions = await Promise.all(
      entries
        .filter(
          entry =>
            entry.isDirectory() && !dataFolder.isDeletedSession(entry.name)
        )
        .map(async entry => {
          if (unmigrated(entry.name as SessionId) !== undefined)
            return asId(entry.name)
          const endFile = beginStartup('store-enumeration', entry.name)
          let file: Awaited<ReturnType<typeof stat>> | null
          try {
            file = await stat(
              join(directory, entry.name, 'session.sqlite')
            ).catch(error => {
              if (options.report !== undefined && !isErrno(error, 'ENOENT'))
                report(
                  `${entry.name}: The session file could not be read. ${String(error)}`,
                  { ...diagnosticSession(entry.name), error }
                )
              return null
            })
          } finally {
            endFile?.()
          }
          if (options.report !== undefined && file !== null && !file.isFile())
            report(
              `${entry.name}: The session store is not a file.`,
              diagnosticSession(entry.name)
            )
          return file?.isFile() ? asId(entry.name) : null
        })
    )
    return sessions.filter(session => session !== null).sort()
  }
  /** Read every session, leaving out one deleted since the folder was listed. */
  const everySession = async <T>(
    read: (sessionId: SessionId) => T,
    onEnumerated?: () => void
  ): Promise<T[]> => {
    const sessions = await ids()
    onEnumerated?.()
    return sessions.flatMap(id => {
      try {
        return [read(id)]
      } catch (error) {
        if (!hasSession(id)) return []
        throw error
      }
    })
  }
  /** The failure of a session whose store is still at an older version, if it is one. */
  const unmigrated = (sessionId: SessionId) => {
    const current = failed.get(sessionId)
    return current?.failure.code === 'store-migration-failed'
      ? current.failure
      : undefined
  }

  const unreadableView = (sessionId: SessionId) => {
    const failure = unmigrated(sessionId)
    if (failure === undefined) return undefined
    return unreadableSessionSchema.parse({
      sessionId,
      state: 'failed',
      failure: { code: failure.code, message: failure.message, options: [] }
    })
  }

  const bindingsFor = (sessionId: string) => {
    const saved = host.savedBindings(asId(sessionId))
    const bindings = new Map<
      string,
      {
        provider: string
        vendorIds: string[]
        settings: ReturnType<typeof settingsSchema.parse>
      }
    >()
    for (const { definition, resume } of saved) {
      if (resume === undefined) continue
      const { settings } = definition.settings
      bindings.set(`${definition.providerId}/${resume.vendorSessionId}`, {
        provider: definition.providerId,
        vendorIds: [resume.vendorSessionId],
        settings: savedSettings(sessionId, settings)
      })
    }
    return [...bindings.values()]
  }

  const shell = options.holdShell?.()
  const shellReady = shell?.firstRead()
  const shutdown = new AbortController()
  const releaseShell = (): void => {
    if (shutdown.signal.aborted) return
    shutdown.abort()
    shell?.release()
  }
  const services = createProviderServices({
    directory: dataDirectory,
    providers: options.providers,
    ...(shellReady === undefined
      ? {}
      : { readiness: { ready: shellReady, signal: shutdown.signal } }),
    ...(options.report === undefined ? {} : { report: options.report }),
    assertOpen() {
      if (phase === 'detached' || phase === 'closed') throw releasedFolder()
      if (phase !== 'open')
        throw new HyperFailure(
          'hyper-unavailable',
          'The session manager is shutting down.'
        )
    },
    async bindings() {
      return (
        await everySession(id =>
          unmigrated(id) === undefined ? bindingsFor(id) : []
        )
      ).flat()
    }
  })

  type ViewTiming = SavedSnapshotTiming & { parse: number }
  const newViewTiming = (): ViewTiming => ({
    openActive: 0,
    state: 0,
    snapshotState: 0,
    historySummary: 0,
    pastIncarnations: 0,
    pastStoresOpened: 0,
    savedBindings: 0,
    heldDeferred: 0,
    close: 0,
    parse: 0
  })
  const viewMs = (value: number) => `${value.toFixed(1)}ms`
  const formatViewTiming = (timing: ViewTiming) =>
    [
      `openActive=${viewMs(timing.openActive)}`,
      `state=${viewMs(timing.state)}`,
      `snapshotState=${viewMs(timing.snapshotState)}`,
      `historySummary=${viewMs(timing.historySummary)}`,
      `pastIncarnations=${viewMs(timing.pastIncarnations)}`,
      `pastStoresOpened=${timing.pastStoresOpened}`,
      `savedBindings=${viewMs(timing.savedBindings)}`,
      `heldDeferred=${viewMs(timing.heldDeferred)}`,
      `close=${viewMs(timing.close)}`,
      `sessionViewSchema.parse=${viewMs(timing.parse)}`
    ].join(' ')

  const readView = (sessionId: string, timing?: ViewTiming) => {
    const old = unmigrated(asId(sessionId))
    if (old !== undefined)
      throw new HyperFailure('hyper-unavailable', old.message, { sessionId })
    const id = asId(sessionId)
    if (!hasSession(id)) history(sessionId)
    let snapshot: ReturnType<KeeperHost['sessionViewSnapshot']>
    try {
      snapshot = host.sessionViewSnapshot(id, timing)
    } catch (cause) {
      throw new HyperFailure('other', 'The session log could not be read.', {
        cause,
        sessionId: id
      })
    }
    return formatView(id, snapshot, timing)
  }

  const formatView = (
    id: SessionId,
    snapshot: ReturnType<
      KeeperHost['listedSessionSnapshot' | 'sessionViewSnapshot']
    >,
    timing?: ViewTiming
  ) => {
    const sessionId: string = id
    const {
      model: configuredModel,
      settings,
      folder,
      appendSystemPrompt,
      publicMcpServers,
      vendorTools,
      harnessOptions
    } = snapshot.definition.settings
    const { start } = snapshot
    const model =
      typeof configuredModel === 'string'
        ? configuredModel
        : (start?.model ?? 'unknown')
    const provider = snapshot.definition.providerId
    const requests = [...(pending.get(sessionId)?.values() ?? [])]
    const question = requests.find(request => request.what.kind === 'question')
    const catchingUp = startupRecovery.has(id)
    const pendingQuestionId =
      question !== undefined
        ? publicQuestionId(question)
        : catchingUp
          ? (snapshot.savedQuestionId ?? null)
          : null
    const { openApprovalIds, openNonBlockingApprovalIds } = approvalLists(
      snapshot.summary.openApprovals
    )
    if (snapshot.summary.selectionIssue !== undefined)
      reportRejectedEvent(
        `${sessionId}: Saved selection could not be read. ${snapshot.summary.selectionIssue}`,
        `${sessionId}/selection/${snapshot.summary.selectionIssue}`
      )
    const servers = sessionViewSchema.shape.mcpServers.safeParse(
      publicMcpServers === undefined ? [] : publicMcpServers
    )
    if (!servers.success)
      reportRejectedEvent(
        `${sessionId}: Saved MCP servers could not be read. ${servers.error.message}`,
        `${sessionId}/mcp-servers`
      )
    if (
      vendorTools !== null &&
      typeof vendorTools === 'object' &&
      !Array.isArray(vendorTools) &&
      typeof Reflect.get(vendorTools, 'helpers') === 'object'
    )
      throw new HyperFailure(
        'invalid-request',
        'This session uses the removed foregroundOnly helper setting.',
        { sessionId }
      )
    // Read back from the log (the history summary), only where the
    // provider reports goal state.
    const goals = services.metadata(provider)?.support.goals
    const goal =
      goals !== undefined && goals !== false && goals.state
        ? (snapshot.summary.goal ?? null)
        : undefined
    const view = {
      sessionId,
      provider,
      model,
      modelName: nameModel(provider, model),
      ...(goal === undefined ? {} : { goal }),
      settings: savedSettings(sessionId, settings),
      ...(harnessOptions === undefined ? {} : { harnessOptions }),
      folder: folder ?? start?.folder ?? dataDirectory,
      appendSystemPrompt: appendSystemPrompt ?? null,
      mcpServers: servers.success ? servers.data : [],
      hostTools: snapshot.definition.declaredTools.tools.map(
        tool => tool.id ?? tool.name
      ),
      vendorTools: vendorTools ?? {},
      ...(snapshot.forkedFrom === undefined
        ? {}
        : { forkedFrom: snapshot.forkedFrom }),
      activeTurnId: snapshot.activeTurnId,
      pendingQuestionId,
      openApprovalIds,
      openNonBlockingApprovalIds,
      queueHold: snapshot.queueHold,
      ...(catchingUp ? { catchingUp: true as const } : {}),
      state: failed.has(asId(sessionId))
        ? 'failed'
        : pendingQuestionId !== null || openApprovalIds.length > 0
          ? 'waiting'
          : snapshot.activeTurnId === null
            ? 'idle'
            : 'working',
      since: snapshot.since ?? start?.at ?? 0,
      vendorSessionId: snapshot.resume?.vendorSessionId ?? null,
      pastVendorSessionIds: snapshot.pastVendorSessionIds,
      process: processView(snapshot.child),
      providerState: null,
      failure: failureView(asId(sessionId))
    }
    if (timing === undefined) return sessionViewSchema.parse(view)
    const started = performance.now()
    try {
      return sessionViewSchema.parse(view)
    } finally {
      timing.parse = performance.now() - started
    }
  }

  const viewOf = (sessionId: string, timing?: ViewTiming) => {
    if (options.report === undefined) return readView(sessionId)
    const started = performance.now()
    const phases = timing ?? newViewTiming()
    try {
      return readView(sessionId, phases)
    } finally {
      const total = performance.now() - started
      if (total >= 100)
        report(
          `Slow session view: total=${viewMs(total)} ${formatViewTiming(phases)}`,
          { sessionId }
        )
    }
  }
  const failureView = (sessionId: SessionId) => {
    const current = failed.get(sessionId)
    return current === undefined
      ? null
      : {
          code: current.failure.code,
          message: current.failure.message,
          options: [...current.options]
        }
  }

  const getSession = async ({ sessionId }: { sessionId: string }) =>
    viewOf(sessionId)

  const routing = createRouting({
    catchingUp: id => startupRecovery.has(asId(id)),
    waitForCatchUp: id => waitForStartupRecovery(asId(id)),
    host,
    queuedPromptFormat: sessionId => {
      const { definition } = host.sessionSnapshot({ sessionId })
      return services.metadata(definition.providerId)?.queuedPromptFormat
    },
    startsCommand: (sessionId, text) => {
      const { definition } = host.sessionSnapshot({ sessionId })
      // A rule that throws says nothing: the message is delivered as any other.
      try {
        return (
          services.metadata(definition.providerId)?.startsCommand?.(text) ===
          true
        )
      } catch {
        return false
      }
    },
    imageSteer: sessionId => {
      const provider = host.sessionSnapshot({ sessionId }).definition.providerId
      return services.metadata(provider)?.support.images?.steer === true
    },
    commandLog,
    hasHistoryEvent: (sessionId, id) =>
      host.hasHistoryEvent(asId(sessionId), id),
    append(sessionId, entry) {
      append(sessionId, entry)
      if (opening) routing.observe(sessionId, [entry])
    },
    appendBatch(sessionId, operationId, entries) {
      host.appendHistory({
        sessionId,
        operationId,
        entries: entries.map(entry => jsonValueSchema.parse(entry))
      })
      // Recovery must see the atomically settled selection even before publishing starts.
      if (opening) routing.observe(sessionId, entries)
      else publish(sessionId)
    },
    async view({ sessionId }) {
      const id = asId(sessionId)
      const { activeTurnId, summary } = host.sessionSnapshot({ sessionId: id })
      const requests = [...(pending.get(sessionId)?.values() ?? [])]
      const question = requests.find(
        request => request.what.kind === 'question'
      )
      const pendingQuestionId =
        question === undefined ? null : publicQuestionId(question)
      const { openApprovalIds } = approvalLists(summary.openApprovals)
      const state = failed.has(id)
        ? 'failed'
        : pendingQuestionId !== null || openApprovalIds.length > 0
          ? 'waiting'
          : activeTurnId === null
            ? 'idle'
            : 'working'
      return { activeTurnId, pendingQuestionId, openApprovalIds, state }
    },
    phase: () => (stoppingAll === undefined ? phase : 'closed'),
    question: sessionId => {
      const question = [...(pending.get(sessionId)?.values() ?? [])].find(
        item => item.what.kind === 'question'
      )
      if (question !== undefined)
        host.hasQuestion(sessionId, publicQuestionId(question))
      // The pump knows a question before a subscriber can see its entry.
      return (
        question?.id ??
        [...host.knownRequests(sessionId)].find(
          ([, what]) => what.kind === 'question'
        )?.[0]
      )
    },
    ask: (sessionId, questionId) => {
      const open = [
        ...[...(pending.get(sessionId)?.values() ?? [])].map(item => ({
          id: item.id,
          what: item.what
        })),
        ...[...host.knownRequests(sessionId)].map(([id, what]) => ({
          id,
          what
        }))
      ].flatMap(item =>
        item.what.kind === 'question'
          ? [{ request: item, questionId: publicQuestionId(item) }]
          : []
      )
      const found =
        questionId === undefined
          ? open[0]
          : open.find(item => item.questionId === questionId)
      if (found === undefined || found.request.what.kind !== 'question')
        return undefined
      return {
        request: found.request.id,
        questionId: found.questionId,
        questions: found.request.what.question.questions
      }
    },
    ...(options.report === undefined ? {} : { report: options.report })
  })
  let listSeedFailure: { error: unknown } | undefined
  const cancelStartupRecovery = async () => {
    if (startupRecovery.size === 0) return
    phase = 'releasing'
    recoveryReady.resolve()
    await host
      .release(async () => {
        await Promise.allSettled(startupRecovery.values())
      })
      .catch(() => {})
  }
  let startupAttachFinished = false
  let scratchSessions: Awaited<ReturnType<typeof host.attach>>['scratches'] = []
  try {
    const opened = await host.attach({
      lockTimeoutMs: options.lockTimeoutMs ?? 5_000,
      onAcquired(id, completion) {
        if (startupPhases !== undefined) startupReplays.push(completion)
        const recovery = (async () => {
          await recoveryReady.promise
          const result = await completion
          if (phase !== 'open' || stoppingAll !== undefined)
            throw releasedFolder()
          try {
            if (result.state === 'failed') {
              host.holdQueue(id)
              if (failed.get(id)?.failure !== result.detail.failure)
                recordFailure(id, result.detail.failure, result.detail)
            } else {
              if (result.state === 'attached') await recoverApprovals(id)
              await routing.reopen(id)
              routing.restoreObserved(
                id,
                host.sessionSnapshot({ sessionId: id }).summary.observedQueue
              )
            }
          } catch (error) {
            const detail = storeOpenFailure(error)
            host.holdQueue(id)
            recordFailure(id, detail.failure, detail)
          }
        })().finally(() => {
          startupRecovery.delete(id)
          host.finishStartupRecovery(id)
          if (phase === 'open' && stoppingAll === undefined) {
            publishLater(id)
            try {
              options.onCaughtUp?.({ sessionId: id })
            } catch {
              // A consumer callback cannot change recovery's outcome.
            }
            if (!failed.has(id)) routing.wake(id)
          }
        })
        startupRecovery.set(id, recovery)
        void recovery.catch(() => {})
      },
      ...(options.onStoreMigration === undefined
        ? {}
        : { onStoreMigration: options.onStoreMigration })
    })
    if (opened.lockHeldBy !== undefined) {
      releaseShell()
      await services.close({ providers: false })
      throw new HyperFailure(
        'already-running',
        'A session manager is already running for this data folder.'
      )
    }
    await sweepDeletedSessions(dataDirectory, (name, error) => {
      try {
        options.report?.({
          message: `Could not remove deleted session folder ${name}: ${error.message}`,
          error
        })
      } catch {
        // A report observer cannot prevent opening the folder.
      }
    })
    for (const id of opened.attached) {
      known.add(id)
      await recoverApprovals(id)
      publishLater(id)
    }
    for (const detail of opened.failed)
      recordFailure(detail.sessionId, detail.failure, detail)
    host.startSessionList()
    try {
      host.seedSessionList(await ids())
    } catch (error) {
      // Match an enumeration failure without preventing the manager from
      // opening other entry points.
      listSeedFailure = { error }
    }
    scratchSessions = opened.scratches
    startupAttachFinished = true
  } finally {
    // A thrown attach still reports. The success path reports once the
    // manager is about to be returned, after the opening session pass.
    if (!startupAttachFinished) {
      // The manager never opens, so its background counts stop here.
      background?.close()
      await cancelStartupRecovery()
      reportStartup()
    }
  }
  let retryListSeed: Promise<void> | undefined
  const scheduleListSeed = () => {
    if (retryListSeed !== undefined) return
    retryListSeed = new Promise<void>(resolve => setImmediate(resolve))
      .then(async () => {
        if (phase !== 'open') return
        const sessions = await ids()
        if (phase !== 'open') return
        host.seedSessionList(sessions)
        listSeedFailure = undefined
      })
      .catch(error => {
        listSeedFailure = { error }
      })
      .finally(() => {
        retryListSeed = undefined
      })
  }
  opening = false
  const requireImages = (
    provider: string,
    sessionId: string,
    role: MessageRole
  ) => {
    const images = services.metadata(provider)?.support.images
    if (images === undefined)
      throw unsupportedByProvider(
        provider,
        'images',
        `${provider} does not support images.`,
        sessionId
      )
    if (images.roles !== undefined && !images.roles.includes(role))
      throw unsupportedByProvider(
        provider,
        'images',
        `${provider} does not take images with a ${role} message.`,
        sessionId
      )
  }
  const send = async (
    input: StoredSend,
    generation?: number,
    waitForRecovery = false
  ) => {
    const started = options.report === undefined ? undefined : performance.now()
    const providerId = host.sessionSnapshot({
      sessionId: asId(input.sessionId)
    }).definition.providerId
    const snapshotMs = started === undefined ? 0 : performance.now() - started
    if (input.images?.length)
      requireImages(providerId, input.sessionId, input.kind ?? 'user')
    const provider = findProvider(options.providers, providerId)
    if (provider !== undefined)
      requireMessageRole({
        provider,
        role: input.kind ?? 'user',
        sessionId: input.sessionId
      })
    return host.duringWork(() => {
      const done = messageTail.foregroundSend()
      return routing
        .send(input, generation, waitForRecovery, started, snapshotMs)
        .finally(done)
    })
  }
  const scratches = new Set(scratchSessions.map(item => item.sessionId))
  try {
    for (const sessionId of await ids()) {
      if (unmigrated(sessionId) !== undefined || scratches.has(sessionId)) {
        atOpen.discard(sessionId)
        continue
      }
      try {
        const saved = openedSummaries.get(sessionId)
        let summary: HistorySummary
        try {
          summary = saved ?? host.sessionSnapshot({ sessionId }).summary
        } catch (error) {
          const detail = storeOpenFailure(error)
          failed.set(sessionId, {
            failure: detail.failure,
            options: detail.options
          })
          atOpen.discard(sessionId)
          options.report?.({
            message: detail.failure.message,
            sessionId,
            error
          })
          continue
        }
        routing.restoreObserved(sessionId, summary.observedQueue)
        routing.parkAtOpen(sessionId)
        if (!startupRecovery.has(sessionId)) await routing.reopen(sessionId)
        atOpen.remember(sessionId, summary.leftAtOpen)
        // A stopped session can be replaced without its own agent going live.
        known.add(sessionId)
        routing.wake(sessionId)
      } catch (error) {
        if (!(error instanceof HyperFailure) || !unreadableHistory.has(error))
          throw error
        atOpen.discard(sessionId)
        options.report?.({ message: error.message })
      }
    }
  } catch (error) {
    await cancelStartupRecovery()
    reportStartup()
    throw error
  }
  openedSummaries.clear()
  // Nothing waits for these: they are not listed, and one that can't be
  // deleted now is tried again at the next open.
  for (const { sessionId, operationId } of scratchSessions)
    void host.cleanupWork(() =>
      cleanupScratch(host, sessionId, operationId, options.report)
    )
  const conversation = conversationMethods({
    host,
    reportRejectedEvent,
    requestTurnIndex: messageTail.requestTurnIndex,
    historyReadActivity(sessionId) {
      const done = messageTail.foreground(sessionId)
      messageTail.firstUse(asId(sessionId))
      return done
    },
    directory: dataDirectory,
    catalogue: services.selectionCatalogue,
    checkSettings: services.checkSettings,
    checkHarnessOptions: (providerId, harnessOptions, sessionId) => {
      const provider = findProvider(options.providers, providerId)
      if (provider !== undefined)
        checkHarnessOptions({
          provider,
          options: harnessOptions,
          ...(sessionId === undefined ? {} : { sessionId })
        })
    },
    nameModel: (provider, model) =>
      options.nameModel?.(provider, model) ??
      resolveModelName(model, services.metadata(provider)?.parseModelId),
    canDeliverHandoff: provider =>
      services.metadata(provider)?.support?.handoff.deliver ?? true,
    canFork: provider =>
      services.metadata(provider)?.support.fork.latest ?? false,
    canDisableMemory: provider =>
      services
        .metadata(provider)
        ?.support.vendorTools.memory?.includes('off') ?? false,
    ...(options.report === undefined ? {} : { report: options.report }),
    validate(sessionId) {
      if (!hasSession(asId(sessionId))) history(sessionId)
    },
    async serialize(sessionId, action) {
      await waitForStartupRecovery(asId(sessionId))
      if (phase !== 'open') throw releasedFolder()
      return routing.serializeSession(sessionId, action)
    },
    changed(sessionId) {
      positionContinuations.delete(sessionId)
      known.add(sessionId)
      publishLater(sessionId)
    }
  })

  const stopEverything = ({ signal }: StopWait = {}): Promise<void> => {
    if (phase === 'detached' || phase === 'closed')
      return Promise.reject(releasedFolder())
    // A call that joins a stop under way brings its own signal to it.
    return host.whileStopping(null, signal, startStopEverything)
  }
  const startStopEverything = (): Promise<void> => {
    if (stoppingAll !== undefined) return stoppingAll
    if (phase !== 'open')
      return Promise.reject(
        new HyperFailure(
          'hyper-unavailable',
          'The session manager is shutting down.'
        )
      )
    stoppingAll = host.stopAll().finally(() => {
      stoppingAll = undefined
    })
    return stoppingAll
  }

  const detach: SessionManager['detach'] = async () => {
    if (phase === 'detached' || phase === 'closed') throw releasedFolder()
    if (releasing !== undefined) return releasing
    phase = 'releasing'
    positionContinuations.clear()
    const tailClosed = messageTail.close()
    for (const listeners of [...subscriptions.values(), ...replaying.values()])
      for (const listener of [...listeners]) listener.close()
    pendingReaderSaves.clear()
    routing.clearQueueRetries()
    services.cancel()
    releaseShell()
    const task = (async () => {
      await host.release(async () => {
        await tailClosed
        await Promise.allSettled(startupRecovery.values())
        await Promise.allSettled(liveCatchUps.values())
        for (const sessionId of changedReaderSessions) {
          const current = liveReads.get(sessionId)
          if (current !== undefined)
            saveReader(
              sessionId,
              current.tail,
              current.project,
              current.anchor,
              current.epoch
            )
        }
        changedReaderSessions.clear()
        liveReads.clear()
      })
      host.clearHistoryEpochs()
      sequenceHeads.clear()
      legacyLastTurns.clear()
      phase = 'detached'
      for (const attempt of approvals.values())
        attempt.result.reject(releasedFolder())
      releaseShell()
      await services.close()
    })()
    releasing = task
    try {
      return await task
    } finally {
      releasing = undefined
    }
  }

  const requireChangeableHostTools = (
    sessionId: string,
    provider: string
  ): void => {
    if (services.metadata(provider)?.support.hostTools !== 'changeable')
      throw unsupportedByProvider(
        provider,
        'hostTools',
        "The tools for this provider can't be updated live.",
        sessionId
      )
  }

  /** One goal call, after the provider's support says it can take it. */
  const goalCall = async (
    input: { sessionId: string; commandId?: string },
    goal: GoalAction
  ): Promise<GoalResult> => {
    if (phase !== 'open') throw releasedFolder()
    if (input.commandId !== undefined)
      assertIdentifier(input.commandId, 'The command id is not valid.')
    const sessionId = asId(input.sessionId)
    const providerId = host.sessionSnapshot({ sessionId }).definition.providerId
    const support = services.metadata(providerId)?.support.goals
    if (support === undefined || support === false)
      throw unsupportedByProvider(
        providerId,
        'goals',
        `${providerId} has no goal Hyper can set.`,
        sessionId
      )
    if ((goal.action === 'pause' || goal.action === 'resume') && !support.pause)
      throw unsupportedByProvider(
        providerId,
        'goalPause',
        `${providerId} cannot pause or resume a goal.`,
        sessionId
      )
    if (goal.action === 'set' && goal.objective.length === 0)
      throw new HyperFailure('invalid-request', 'A goal needs an objective.', {
        sessionId
      })
    if (
      goal.action === 'set' &&
      goal.tokenBudget !== undefined &&
      !support.tokenBudget
    )
      throw unsupportedByProvider(
        providerId,
        'goalTokenBudget',
        `${providerId} takes no token budget for a goal.`,
        sessionId
      )
    // A typed command is a turn of its own: refused while a turn runs.
    const idle =
      goal.action === 'set' ||
      (goal.action === 'clear' && support.setStartsTurn)
    return host.duringWork(async () => {
      const attaching = host.reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      return routing.goal(
        { sessionId, commandId: input.commandId ?? createId(), goal },
        idle
      )
    })
  }

  type ReadEntries = (
    input: Parameters<SessionManager['read']>[0],
    onEntry: (
      entry: import('../events/schema.js').SharedEntry
    ) => void | Promise<void>
  ) => ReturnType<SessionManager['read']>

  const trackRead =
    (read: ReadEntries): SessionManager['read'] =>
    async (input, onEntry) => {
      admitRead()
      const reader = host.trackHistoryRead(input.sessionId)
      const done = messageTail.foreground(input.sessionId)
      const checkDelivery = () => {
        reader.assertOpen()
        if (phase !== 'open')
          throw new HyperFailure(
            'cancelled',
            'The session manager has released this folder.',
            { sessionId: input.sessionId }
          )
      }
      try {
        const result = await read(input, entry => {
          checkDelivery()
          return onEntry(publicEntry(entry))
        })
        checkDelivery()
        return result
      } finally {
        reader.close()
        done()
      }
    }

  const manager: SessionManager = {
    dataDirectory,
    ...services.methods,
    ...conversation,
    async startSession(input) {
      if (phase === 'detached' || phase === 'closed') throw releasedFolder()
      const id = asId(input.sessionId ?? createId())
      const generation = routing.generationForSend(id)
      assertIdentifier(input.provider, 'The provider id is not valid.')
      if (findProvider(options.providers, input.provider) === undefined)
        throw new HyperFailure(
          'invalid-request',
          'No provider is registered with that id.',
          { provider: input.provider }
        )
      const selectedProvider = findProvider(options.providers, input.provider)
      if (selectedProvider !== undefined)
        checkHarnessOptions({
          provider: selectedProvider,
          options: input.harnessOptions,
          sessionId: id
        })
      if (input.images?.length)
        requireImages(input.provider, id, input.role ?? 'user')
      if (selectedProvider !== undefined)
        requireMessageRole({
          provider: selectedProvider,
          role: input.role ?? 'user',
          sessionId: id
        })
      if (input.folder.length === 0 || input.model.length === 0)
        throw new HyperFailure(
          'invalid-request',
          'The session needs a folder and a model.'
        )
      services.checkSettings(input.provider, {
        model: input.model,
        settings: input.settings ?? {}
      })
      let changeTools = false
      const start = async (signal: AbortSignal) => {
        await shellReady
        signal.throwIfAborted()
        if (shutdown.signal.aborted)
          throw new HyperFailure(
            'hyper-unavailable',
            'The session manager is stopping.'
          )
        if (phase !== 'open') throw releasedFolder()
        const declared = selectTools(declarations, input.hostTools ?? [])
        const mcp = input.mcpServers ?? []
        if (
          options.hostTools !== undefined &&
          declared.tools.length > 0 &&
          mcp.some(server => server.name === options.hostTools?.name)
        )
          throw new HyperFailure(
            'invalid-request',
            `An MCP server can't have the host tools' name, ${options.hostTools.name}.`
          )
        const { memory, ...choices } = vendorToolsSchema.parse(
          input.vendorTools ?? {}
        )
        const vendorTools = {
          ...choices,
          ...(memory === 'off' ? { memory } : {})
        }
        if (hasSession(id)) {
          const stored = await getSession({ sessionId: id })
          changeTools =
            input.hostTools !== undefined &&
            !isDeepStrictEqual(
              [...stored.hostTools].sort(),
              [...input.hostTools].sort()
            )
          if (
            input.harnessOptions !== undefined &&
            !isDeepStrictEqual(stored.harnessOptions, input.harnessOptions)
          )
            throw new HyperFailure(
              'invalid-request',
              'Use changeSelection to change harness options.',
              { sessionId: id }
            )
          if (stored.provider !== input.provider)
            throw new HyperFailure(
              'invalid-request',
              'That session uses a different provider.',
              { sessionId: id, provider: input.provider }
            )
          if (
            stored.model !== input.model ||
            Object.keys(input.settings ?? {}).some(
              key =>
                input.settings?.[key] !== undefined &&
                !isDeepStrictEqual(stored.settings[key], input.settings?.[key])
            )
          )
            throw new HyperFailure(
              'invalid-request',
              "Changing a conversation's model or settings isn't supported yet.",
              { sessionId: id }
            )
          if (
            input.vendorTools?.memory !== undefined &&
            (memory ?? 'leave') !== (stored.vendorTools.memory ?? 'leave')
          )
            throw unsupportedByProvider(
              input.provider,
              'vendorTools',
              "Changing memory on an existing session isn't supported.",
              id
            )
          if (
            input.vendorTools?.memory === undefined &&
            stored.vendorTools.memory === 'off'
          )
            vendorTools.memory = 'off'
          if (changeTools) requireChangeableHostTools(id, stored.provider)
          if (
            input.vendorTools !== undefined &&
            !isDeepStrictEqual(stored.vendorTools, vendorTools)
          ) {
            const snapshot = host.sessionSnapshot({ sessionId: id })
            const result = await host.replaceConversation({
              sessionId: id,
              operationId: createId(),
              expected: snapshot.expected,
              target: {
                ...snapshot.definition,
                settings: { ...snapshot.definition.settings, vendorTools }
              },
              mode: { kind: 'relaunch' },
              historyChange: { kind: 'vendor-tools-changed' }
            })
            if ('refused' in result) reject(result.refused, id)
            return id
          }
          if (
            input.prompt.length === 0 &&
            !input.images?.length &&
            host.sessionSnapshot({ sessionId: id }).agentGone
          ) {
            const result = await host.ensureAgent(id)
            if ('refused' in result) reject(result.refused, id)
          }
          return id
        }
        if (
          memory === 'off' &&
          !services
            .metadata(input.provider)
            ?.support.vendorTools.memory?.includes('off')
        )
          throw unsupportedByProvider(
            input.provider,
            'vendorTools',
            `${input.provider} does not support turning memory off.`,
            id
          )
        const selection = await services.resolveStart(input.provider, {
          model: input.model,
          ...(input.settings === undefined ? {} : { settings: input.settings })
        })
        signal.throwIfAborted()
        const sessionId = await host.createSession({
          sessionId: id,
          providerId: input.provider as ProviderId,
          settings: sessionSettings({
            selection,
            hyper: {
              ...(input.harnessOptions === undefined
                ? {}
                : { harnessOptions: input.harnessOptions }),
              folder: input.folder,
              appendSystemPrompt: input.appendSystemPrompt,
              publicMcpServers: mcp,
              mcpServers: Object.fromEntries(
                mcp.map(({ name, env, ...server }) => [
                  name,
                  {
                    ...server,
                    ...(env === null ? {} : { env })
                  }
                ])
              ),
              vendorTools
            }
          }),
          declaredTools: declared
        })
        known.add(sessionId)
        publishLater(sessionId)
        append(
          sessionId,
          makeEntry(sessionId, {
            type: 'session.started',
            provider: input.provider,
            model: selection.model,
            modelName:
              options.nameModel?.(input.provider, selection.model) ??
              resolveModelName(
                selection.model,
                services.metadata(input.provider)?.parseModelId
              ),
            folder: input.folder,
            settings: selection.settings
          })
        )
        return sessionId
      }
      return host.duringWork(async signal => {
        const catchingUp = waitForStartupRecovery(id)
        if (catchingUp !== undefined) await catchingUp
        const sessionId = await routing.serializeSession(id, () =>
          start(signal)
        )
        signal.throwIfAborted()
        if (changeTools && input.hostTools !== undefined)
          await manager.setHostTools({ sessionId, hostTools: input.hostTools })
        if (input.prompt.length > 0 || input.images?.length)
          await send(
            {
              sessionId,
              text: input.prompt,
              queue: false,
              ...(input.images === undefined ? {} : { images: input.images }),
              ...(input.commandId === undefined
                ? {}
                : { commandId: input.commandId }),
              ...(input.metadata === undefined
                ? {}
                : { metadata: input.metadata }),
              ...(input.role === undefined ? {} : { kind: input.role })
            },
            generation,
            true
          )
        return { sessionId }
      })
    },
    send: input => send(storedSendOf(input)),
    releaseQueue: input => host.duringWork(() => routing.releaseQueue(input)),
    async continueTurn(input) {
      // A continue is never saved for the next host: it is refused while
      // this one is letting go.
      if (phase !== 'open') throw releasedFolder()
      const sessionId = asId(input.sessionId)
      const attaching = host.reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      const snapshot = host.sessionSnapshot({ sessionId })
      const providerId = snapshot.definition.providerId
      if (services.metadata(providerId)?.support.continueTurn === false)
        throw unsupportedByProvider(
          providerId,
          'continueTurn',
          `${providerId} cannot continue a turn without a message.`,
          input.sessionId
        )
      const last = snapshot.summary.lastCompletedTurn
      const ended = last === undefined ? null : host.lastTurn(sessionId, last)
      return host.duringWork(() =>
        routing.continueTurn(
          {
            sessionId: input.sessionId,
            commandId: input.commandId ?? createId()
          },
          last === undefined || ended == null
            ? null
            : { turnId: last, outcome: ended.outcome }
        )
      )
    },
    setGoal: input =>
      goalCall(input, {
        action: 'set',
        objective: input.objective,
        ...(input.tokenBudget === undefined
          ? {}
          : { tokenBudget: input.tokenBudget })
      }),
    pauseGoal: input => goalCall(input, { action: 'pause' }),
    resumeGoal: input => goalCall(input, { action: 'resume' }),
    clearGoal: input => goalCall(input, { action: 'clear' }),
    async restartAgent(input) {
      if (phase !== 'open') throw releasedFolder()
      const sessionId = asId(input.sessionId)
      if (!hasSession(sessionId)) history(input.sessionId)
      await waitForStartupRecovery(sessionId)
      if (phase !== 'open') throw releasedFolder()
      const already = restarting.get(sessionId)
      if (already !== undefined)
        return host.whileStopping(sessionId, input.signal, () => already)
      const current = failed.get(sessionId)
      if (current === undefined) return { restarted: true }
      if (!current.options.includes('restart-agent'))
        throw new HyperFailure(
          'invalid-request',
          "The session's agent is not waiting for a restart.",
          { sessionId }
        )
      // The agent can't be driven, so a turn it was in can never finish here:
      // the restart doesn't wait for one.
      const run = (async () => {
        const result = await host.duringWork(() =>
          host.restartAgent({ sessionId, force: true, requireResume: true })
        )
        if ('refused' in result) reject(result.refused, sessionId)
        failed.delete(sessionId)
        known.add(sessionId)
        publishLater(sessionId)
        return { restarted: true as const }
      })()
      restarting.set(sessionId, run)
      try {
        return await host.whileStopping(sessionId, input.signal, () => run)
      } finally {
        restarting.delete(sessionId)
      }
    },
    async leftAtOpen() {
      admitRead()
      return atOpen.list()
    },
    async listCommands(input) {
      admitRead()
      if (input.sessionId === undefined)
        return services.listFolderCommands({
          providerId: input.provider,
          folder: input.folder,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        })
      const id = asId(input.sessionId)
      if (!hasSession(id)) history(input.sessionId)
      const { definition } = host.sessionSnapshot({ sessionId: id })
      const provider = definition.providerId
      const how = services.sessionCommands(provider, id)
      // Asked of a process of the provider's own, started as this session's
      // agent is: the session's agent is not needed and not started.
      const attaching = host.reattachDeferred(id)
      if (attaching !== undefined) await attaching
      if (
        how === 'folder' ||
        (how === 'when-running' &&
          host.sessionSnapshot({ sessionId: id }).agentGone)
      )
        return services.listFolderCommands({
          providerId: provider,
          folder: String(definition.settings['folder']),
          sessionId: id,
          settings: definition.settings,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        })
      // The session's own agent answers, or has announced its list.
      if (how !== 'when-running') {
        const ready = await host.ensureAgent(id)
        if ('refused' in ready) reject(ready.refused, id)
      }
      const list =
        how === 'announced'
          ? await host.announcedCommands(id, input.signal)
          : await host.askCommands(id, input.signal)
      if (list === 'unannounced')
        return reject(
          {
            code: 'restart-required',
            message:
              'The agent announced no commands since it started. Restart it to list them.'
          },
          id
        )
      // The agent ended as it was asked: answer as for a stopped session.
      if (list === null && how === 'when-running')
        return services.listFolderCommands({
          providerId: provider,
          folder: String(definition.settings['folder']),
          sessionId: id,
          settings: definition.settings,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        })
      if (list === null)
        throw new HyperFailure(
          'provider-unavailable',
          'The agent ended before it gave its commands.',
          { provider, sessionId: id }
        )
      if ('refused' in list) return reject(list.refused, id)
      return list
    },
    async readResource(input) {
      admitRead()
      const attaching = host.reattachDeferred(asId(input.sessionId))
      if (attaching !== undefined) await attaching
      const sessionId = toolUiSession(input.sessionId, 'readResource')
      const answer = await host.readResource(
        sessionId,
        { type: 'read-resource', server: input.server, uri: input.uri },
        input.signal
      )
      return toolUiAnswer(answer, sessionId)
    },
    async callTool(input) {
      admitRead()
      const attaching = host.reattachDeferred(asId(input.sessionId))
      if (attaching !== undefined) await attaching
      const sessionId = toolUiSession(input.sessionId, 'callTool')
      const answer = await host.callTool(
        sessionId,
        {
          type: 'call-tool',
          server: input.server,
          tool: input.tool,
          ...(input.arguments === undefined
            ? {}
            : { arguments: input.arguments })
        },
        input.signal
      )
      return toolUiAnswer(answer, sessionId)
    },
    async listWork(input) {
      admitRead()
      const { id, work } = workSupport(input.sessionId)
      const attaching = host.reattachDeferred(id)
      if (attaching !== undefined) await attaching
      // Reattachment may have replayed changes to the record's open work.
      const recorded = [
        ...(host
          .sessionSnapshot({ sessionId: id })
          .summary.openWork?.values() ?? [])
      ]
      const asked =
        work.list.length > 0
          ? await host.askWork(id, { op: 'list' }, input.signal)
          : null
      if (asked !== null && 'refused' in asked) return reject(asked.refused, id)
      if (asked === null || asked.op !== 'list')
        return {
          work: recorded.map(item => ({ work: item, from: 'record' as const }))
        }
      // The harness answers for the kinds it lists; the record for the rest.
      const listed = new Set<string>(work.list)
      return {
        work: [
          ...asked.work.map(item => ({ work: item, from: 'harness' as const })),
          ...recorded
            .filter(item => !listed.has(item.kind))
            .map(item => ({ work: item, from: 'record' as const }))
        ]
      }
    },
    async cancelWork(input) {
      const result = await workControl(
        input.sessionId,
        { op: 'cancel', workId: input.workId },
        work => work.cancel.length > 0,
        input.signal
      )
      return { raw: 'raw' in result ? result.raw : null }
    },
    async cancelAllWork(input) {
      const result = await workControl(
        input.sessionId,
        { op: 'cancel-all' },
        work => work.cancelAll,
        input.signal
      )
      return { raw: 'raw' in result ? result.raw : null }
    },
    async readWorkOutput(input) {
      const result = await workControl(
        input.sessionId,
        { op: 'read-output', workId: input.workId },
        work => work.readOutput,
        input.signal
      )
      if (!('output' in result))
        throw new HyperFailure(
          'provider-unavailable',
          'The provider answered without the output.',
          { sessionId: input.sessionId }
        )
      return result.output
    },
    async reorderWork(input) {
      const result = await workControl(
        input.sessionId,
        { op: 'reorder', workIds: [...input.workIds] },
        work => work.queuedControls.includes('reorder'),
        input.signal
      )
      return { raw: 'raw' in result ? result.raw : null }
    },
    async editWork(input) {
      const result = await workControl(
        input.sessionId,
        { op: 'edit', workId: input.workId, text: input.text },
        work => work.queuedControls.includes('edit'),
        input.signal
      )
      return { raw: 'raw' in result ? result.raw : null }
    },
    async startWork(input) {
      const result = await workControl(
        input.sessionId,
        { op: 'start', workId: input.workId },
        work => work.queuedControls.includes('start'),
        input.signal
      )
      return { raw: 'raw' in result ? result.raw : null }
    },
    async deleteSession({ signal, ...input }) {
      const { sessionId } = input
      asId(sessionId)
      if (phase !== 'open') throw releasedFolder()
      const catchingUp = waitForStartupRecovery(asId(sessionId))
      if (catchingUp !== undefined) await catchingUp
      const diagnostic = changeDiagnostic(
        options.report,
        'deleteSession',
        sessionId
      )
      const admitted = diagnostic('serialization')
      return routing.serializeSession(sessionId, async () => {
        admitted()
        const view = await getSession(input)
        if (view.activeTurnId !== null)
          throw new HyperFailure(
            'invalid-request',
            'A running session cannot be deleted.'
          )
        await appendDeletedBindings(dataDirectory, bindingsFor(sessionId))
        const result = await messageTail.withoutBuild(asId(sessionId), () =>
          host.whileStopping(asId(sessionId), signal, () =>
            host.deleteSession({ sessionId: asId(sessionId) })
          )
        )
        if ('refused' in result) reject(result.refused, sessionId)
        for (const subscription of [
          ...(subscriptions.get(sessionId) ?? []),
          ...(replaying.get(sessionId) ?? [])
        ])
          subscription.close()
        routing.forget(sessionId)
        liveReads.delete(sessionId)
        sequenceHeads.delete(sessionId)
        positionContinuations.delete(sessionId)
        legacyLastTurns.delete(asId(sessionId))
        host.forgetHistoryEpoch(asId(sessionId))
        savedReaderTails.delete(sessionId)
        messageTail.forget(asId(sessionId))
        known.delete(sessionId)
        pendingReaderSaves.delete(sessionId)
        pending.delete(sessionId)
        failed.delete(asId(sessionId))
      })
    },
    async changeSelection(input) {
      if (phase !== 'open') throw releasedFolder()
      const { sessionId } = input
      const change = async (signal: AbortSignal) => {
        const attaching = host.reattachDeferred(asId(sessionId))
        if (attaching !== undefined) await attaching
        const view = await getSession(input)
        const provider = services.metadata(view.provider)
        const selectedProvider = findProvider(options.providers, view.provider)
        const harnessOptions = input.harnessOptions ?? view.harnessOptions
        if (selectedProvider !== undefined)
          checkHarnessOptions({
            provider: selectedProvider,
            options: harnessOptions,
            sessionId
          })
        const changedOptions = !isDeepStrictEqual(
          view.harnessOptions?.[view.provider],
          harnessOptions?.[view.provider]
        )
        services.checkSettings(view.provider, {
          model: input.model,
          settings: input.settings ?? {}
        })
        const catalogue = await services.selectionCatalogue(view.provider)
        signal.throwIfAborted()
        const selection = Catalogue.storedSelection({
          model: input.model,
          settings: Catalogue.carryOver(catalogue, {
            model: input.model,
            stored: view.settings,
            given: input.settings ?? {}
          })
        })
        const id = asId(sessionId)
        const next = { model: selection.model, settings: selection.settings }
        const reportedSelection = (reported: SessionSettings) => {
          const settings = settingsSchema.safeParse(reported['settings']).data
          if (typeof reported['model'] !== 'string' || settings === undefined)
            throw new HyperFailure(
              'other',
              'The provider reported invalid settings.',
              { sessionId }
            )
          return { model: reported['model'], settings }
        }
        const apply = async () => {
          if (
            input.harnessOptions !== undefined &&
            !changedOptions &&
            input.model === view.model &&
            isDeepStrictEqual(selection.settings, view.settings)
          )
            return next
          if (host.sessionSnapshot({ sessionId: id }).agentGone) return next
          const result: SendResult = changedOptions
            ? {
                delivery: 'not-written',
                refused: {
                  code: 'restart-required',
                  message: 'Harness options require a restart.'
                }
              }
            : await host.send({
                sessionId: id,
                id: createId(),
                // This change belongs to the conversation, not the active turn.
                owningTurnId: null,
                command: { type: 'set-model', settings: next }
              })
          if (result.refused?.code === 'agent-unavailable') return next
          if (result.refused?.code === 'restart-required') {
            const snapshot = host.sessionSnapshot({ sessionId: id })
            if (snapshot.agentGone) return next
            if (!snapshot.idle)
              throw new HyperFailure(
                'invalid-request',
                'These settings require an agent restart. Try again when the session is idle.',
                { sessionId, refusal: 'restart-required' }
              )
            const replaced = await host.replaceConversation({
              sessionId: id,
              operationId: createId(),
              expected: snapshot.expected,
              target: {
                ...snapshot.definition,
                settings: {
                  ...withSessionSelection(snapshot.definition.settings, next),
                  ...(harnessOptions === undefined ? {} : { harnessOptions })
                }
              },
              mode: { kind: 'relaunch' },
              historyChange: { kind: 'launch-settings-changed' }
            })
            if ('refused' in replaced) reject(replaced.refused, sessionId)
            return reportedSelection(
              host.sessionSnapshot({ sessionId: id }).definition.settings
            )
          }
          if (result.refused !== undefined) reject(result.refused, sessionId)
          if (result.settings?.kind === 'refused') {
            const { error, failure } = result.settings
            if (failure !== undefined)
              throw operationFailure(failure, { sessionId, cause: error })
            throw new HyperFailure(
              'invalid-request',
              typeof error === 'string'
                ? error
                : 'The provider refused the settings.',
              { sessionId, cause: error }
            )
          }
          if (result.settings?.kind === 'applied')
            return reportedSelection(result.settings.reported)
          throw new HyperFailure(
            'provider-unavailable',
            'The provider did not report that it applied the settings.',
            { sessionId, provider: view.provider }
          )
        }
        const applied = await apply()
        signal.throwIfAborted()
        const model = catalogue?.models.find(item => item.id === applied.model)
        const window =
          model?.options
            .map(option =>
              option.kind === 'select'
                ? option.choices.find(
                    choice => choice.id === applied.settings[option.id]
                  )?.contextWindow
                : undefined
            )
            .find(value => value !== undefined) ??
          model?.contextWindow ??
          null
        const previousContext = host.previousContext(
          asId(sessionId),
          host.sessionSnapshot({ sessionId: asId(sessionId) }).summary
            .lastCompletedTurn
        )
        save(
          sessionId,
          makeEntry(sessionId, {
            type: 'session.selection',
            ...(harnessOptions === undefined ? {} : { harnessOptions }),
            model: applied.model,
            settings: applied.settings,
            modelName:
              options.nameModel?.(view.provider, applied.model) ??
              resolveModelName(applied.model, provider?.parseModelId),
            contextWindow: window,
            previousContext
          })
        )
        publishLater(sessionId)
        return Catalogue.storedSelection(applied)
      }
      return host.duringWork(() =>
        routing.serializeSession(sessionId, () => host.duringWork(change))
      )
    },
    async setHostTools(input) {
      if (phase !== 'open') throw releasedFolder()
      return routing.serializeSession(input.sessionId, async () => {
        const sessionId = asId(input.sessionId)
        const attaching = host.reattachDeferred(sessionId)
        if (attaching !== undefined) await attaching
        await host.waitForHostTools(sessionId)
        const snapshot = host.sessionSnapshot({ sessionId })
        const view = await getSession(input)
        if (new Set(input.hostTools).size !== input.hostTools.length)
          throw new HyperFailure(
            'invalid-request',
            'A host tool was asked for twice.',
            { sessionId }
          )
        const target = selectTools(declarations, input.hostTools)
        if (
          options.hostTools !== undefined &&
          target.tools.length > 0 &&
          view.mcpServers.some(
            server => server.name === options.hostTools?.name
          )
        )
          throw new HyperFailure(
            'invalid-request',
            `An MCP server can't have the host tools' name, ${options.hostTools.name}.`
          )
        if (isDeepStrictEqual(snapshot.definition.declaredTools, target))
          return { changed: false }
        requireChangeableHostTools(sessionId, view.provider)
        // Every harness reads a tool's allow setting when it starts, so a
        // change to which tools are 'allow' restarts, whatever the provider
        // could change live.
        const allowed = (tools: DeclaredToolSet) =>
          tools.tools
            .filter(tool => tool.permission === 'allow')
            .map(tool => tool.name)
            .sort()
        const mode =
          snapshot.definition.declaredTools.name === target.name &&
          isDeepStrictEqual(
            allowed(snapshot.definition.declaredTools),
            allowed(target)
          )
            ? host.hostToolsChangeMode(sessionId)
            : 'restart'
        if (mode !== 'restart') {
          const result = await host.send({
            sessionId,
            id: createId(),
            owningTurnId: null,
            command: { type: 'set-host-tools', tools: target }
          })
          if (result.refused !== undefined) reject(result.refused, sessionId)
          if (result.hostTools?.kind === 'failed')
            reject(result.hostTools.failure, sessionId)
          if (result.hostTools?.kind !== 'applied')
            throw new HyperFailure(
              'provider-unavailable',
              'The provider did not report the tool change.',
              { sessionId }
            )
          publishLater(sessionId)
          return {
            changed: true,
            applies:
              mode === 'live-now' ? ('now' as const) : ('next-message' as const)
          }
        }
        const { summary } = snapshot
        // `idle` ignores a non-blocking approval. `openRequests` counts it.
        const active = !snapshot.idle
        if (
          active ||
          (summary.openTools?.size ?? 0) > 0 ||
          (summary.openHelpers?.size ?? 0) > 0 ||
          (summary.observedQueue?.queue.queued.length ?? 0) > 0
        ) {
          if (input.ifBusy === 'skip')
            return { changed: false, skippedBusy: true }
          throw new HyperFailure(
            'invalid-request',
            'Changing these tools requires an idle agent.',
            { sessionId }
          )
        }
        const result = await host.replaceConversation({
          sessionId,
          operationId: createId(),
          expected: snapshot.expected,
          target: {
            providerId: snapshot.definition.providerId,
            settings: snapshot.definition.settings,
            declaredTools: target
          },
          mode: { kind: 'relaunch' },
          historyChange: { kind: 'host-tools-changed' }
        })
        if ('refused' in result) {
          if (result.refused.code === 'source-changed')
            throw new HyperFailure('invalid-request', Handoff.staleMessage, {
              sessionId
            })
          reject(result.refused, sessionId)
        }
        publishLater(sessionId)
        return { changed: true, applies: 'now' as const }
      })
    },
    async getSession(input) {
      admitRead()
      const id = asId(input.sessionId)
      const unreadable = unreadableView(id)
      if (unreadable !== undefined) return unreadable
      const view = await getSession(input)
      const snapshot = host.sessionSnapshot({ sessionId: id })
      const {
        epoch,
        tail,
        version: historyVersion
      } = host.historySequenceHead(id)
      const revision = tail.entry
      if (rowEndSequence(revision) === undefined) throw sequenceCapacity(id)
      const saved = sequenceHeads.get(id)
      const head = saved?.view.epoch === epoch ? saved : undefined
      const current =
        head?.view.historyRevision === revision &&
        head.view.tail.incarnation === tail.incarnation
          ? head
          : undefined
      const position = current?.project.position()
      if (position?.overflow) throw sequenceCapacity(id)
      let turn:
        | (NonNullable<ReturnType<KeeperHost['lastTurn']>> & { seq?: number })
        | undefined = snapshot.summary.lastTurnEntry ?? undefined
      // Older summaries saved only the turn ID. Resolve its indexed completion
      // and optional quit marker once per epoch without reading raw history.
      const turnId = snapshot.summary.lastCompletedTurn
      if (
        snapshot.summary.lastTurnEntry === undefined &&
        turnId !== undefined
      ) {
        const cached = legacyLastTurns.get(id)
        if (cached?.epoch === epoch && cached.turnId === turnId)
          turn = cached.entry
        else
          try {
            turn = host.lastTurn(id, turnId)
            legacyLastTurns.set(id, { epoch, turnId, entry: turn })
          } catch (error) {
            report(`Could not read the last turn: ${String(error)}`)
          }
      } else legacyLastTurns.delete(id)
      if (
        turn !== undefined &&
        head?.turn?.id === turn.id &&
        head.turn.seq !== undefined
      )
        turn = { ...turn, seq: head.turn.seq }
      let lastEntryId =
        position?.lastEntryId ?? head?.project.position().lastEntryId ?? null
      if (current === undefined && lastEntryId === null) {
        try {
          const cached = host.readReaderCache(id)
          if (
            cached !== undefined &&
            cached.epoch === epoch &&
            cached.tail.incarnation === tail.incarnation &&
            cached.tail.entry <= revision &&
            cached.tail.position <= tail.position &&
            cached.tail.entry - cached.tail.position ===
              tail.entry - tail.position
          ) {
            savedReaderTails.set(input.sessionId, cached.tail)
            lastEntryId = cached.anchor.id
          }
        } catch (error) {
          report(`Could not read the last entry: ${String(error)}`)
        }
      }
      return {
        ...view,
        activeFrom: host.activeFrom(id),
        historyVersion,
        epoch,
        ...(position !== undefined
          ? { lastSeq: position.lastSeq }
          : revision === 0
            ? { lastSeq: null }
            : {}),
        lastEntryId,
        lastTurn: turn ?? null
      }
    },
    async versionsInUse() {
      admitRead()
      try {
        return await host.versionsInUse()
      } catch (cause) {
        if (cause instanceof HyperFailure) throw cause
        throw new HyperFailure(
          'hyper-unavailable',
          'The running agents’ versions could not be read.',
          { cause }
        )
      }
    },

    async listSessions() {
      admitRead()
      if (listSeedFailure !== undefined) {
        scheduleListSeed()
        throw listSeedFailure.error
      }
      const started =
        options.report === undefined ? undefined : performance.now()
      const sessions = host
        .listSessionIds()
        .map(
          id =>
            unreadableView(id) ?? formatView(id, host.listedSessionSnapshot(id))
        )
      if (started !== undefined) {
        const total = performance.now() - started
        if (total >= 300)
          report(
            `Slow session list: total=${viewMs(total)} sessions=${sessions.length}`
          )
      }
      return sessions
    },
    read: trackRead(async (input, onEntry) => {
      const afterPosition =
        input.after !== null && typeof input.after === 'object'
      if (
        input.maxDecodeBytes !== undefined &&
        (input.entries === undefined ||
          input.after !== undefined ||
          !Number.isSafeInteger(input.maxDecodeBytes) ||
          input.maxDecodeBytes <= 0)
      )
        throw new HyperFailure(
          'invalid-request',
          'Use a positive decode byte limit with a typed entry window.',
          { sessionId: input.sessionId }
        )
      const pageStarted =
        (input.messages !== undefined || afterPosition) &&
        options.report !== undefined
          ? { wall: Date.now(), clock: performance.now() }
          : undefined
      if (
        input.entries !== undefined &&
        (!Number.isSafeInteger(input.entries) ||
          input.entries <= 0 ||
          input.messages !== undefined ||
          (input.after !== undefined && !afterPosition))
      )
        throw new HyperFailure(
          'invalid-request',
          'Use a positive entry count with a position cursor or a typed entry window.',
          { sessionId: input.sessionId }
        )
      if (input.entries !== undefined && input.after === undefined) {
        if (!Array.isArray(input.types) || input.types.length === 0)
          throw new HyperFailure(
            'invalid-request',
            'Use a positive entry count and a nonempty type list, with an optional before position.',
            { sessionId: input.sessionId }
          )
        const id = asId(input.sessionId)
        if (!hasSession(id)) history(input.sessionId)
        const before =
          input.before === undefined
            ? undefined
            : conversationCursorSchema.parse(input.before)
        const view = host.historySnapshot(id)
        const through = rowEndSequence(view.historyRevision)
        if (through === undefined) throw sequenceCapacity(id)
        const result = {
          older: false,
          newer: false,
          historyVersion: view.version,
          activeFrom: activeFromOf(view.compactions),
          epoch: view.epoch,
          through
        }
        if (
          before !== undefined &&
          (before.epoch !== view.epoch || before.seq > through)
        )
          return { ...result, reset: true as const }
        if (through === 0 || before?.seq === 0)
          return { ...result, ready: true }
        const guard = host.guardHistoryEpoch(id, view.epoch)
        try {
          const part = await messageTail.readEntries(
            view,
            input.entries,
            input.types,
            before?.seq,
            input.raw === true,
            input.maxDecodeBytes
          )
          if (!guard.check())
            throw new HyperFailure(
              'other',
              'The conversation changed during the read.',
              { sessionId: id }
            )
          if (part === undefined) {
            messageTail.requestReleases(view)
            return { ...result, ready: false }
          }
          for (const entry of part.entries) {
            if (!guard.check())
              throw new HyperFailure(
                'other',
                'The conversation changed during the read.',
                { sessionId: id }
              )
            await onEntry(entry)
          }
          return {
            ...result,
            older: part.older,
            newer: part.newer,
            ready: true
          }
        } finally {
          guard.close()
        }
      }
      if (
        (input.before !== undefined &&
          (input.after !== undefined || input.messages === undefined)) ||
        (input.messages !== undefined &&
          (!Number.isSafeInteger(input.messages) || input.messages <= 0))
      )
        throw new HyperFailure(
          'invalid-request',
          'Use a positive message count with before or after, not both.',
          { sessionId: input.sessionId }
        )
      const id = asId(input.sessionId)
      if (!hasSession(id)) history(input.sessionId)
      const cursor = afterPosition
        ? conversationCursorSchema.parse(input.after)
        : undefined

      if (cursor !== undefined) {
        const head = host.historySequenceHead(id)
        const pending = positionContinuations.get(id)
        if (
          pending !== undefined &&
          (pending.epoch !== head.epoch || pending.version !== head.version)
        )
          positionContinuations.delete(id)
        const through = rowEndSequence(head.tail.entry)
        if (through === undefined) throw sequenceCapacity(id)
        if (cursor.epoch !== head.epoch || cursor.seq > through)
          return {
            older: false,
            newer: false,
            historyVersion: head.version,
            activeFrom: host.activeFrom(id),
            epoch: head.epoch,
            through,
            reset: true as const
          }
      }
      if (
        cursor === undefined &&
        (input.messages !== undefined ||
          input.types !== undefined ||
          typeof input.after === 'string')
      ) {
        const { after: _after, ...selection } = input
        const indexed = {
          ...selection,
          ...(input.after === undefined
            ? {}
            : { after: input.after as string | null })
        }
        const view = host.historySnapshot(id)
        if (indexed.messages === undefined && view.historyRevision > pageRows)
          messageTail.firstUse(id)
        const historyVersion = view.version
        if (indexed.messages !== undefined)
          return readMessagePage(
            input,
            indexed,
            indexed.messages,
            view,
            pageStarted,
            onEntry
          )
        const after = typeof input.after === 'string' ? input.after : null
        const { found } = await replay(
          input.sessionId,
          {
            after,
            canonical: indexed.types === undefined,
            raw: indexed.raw === true,
            ...(indexed.types === undefined ? {} : { types: indexed.types })
          },
          async page => {
            for (const entry of page)
              if (deliversEntry(entry, input)) await onEntry(entry)
          },
          indexed.types === undefined ? view : undefined
        )
        if (!found)
          throw new HyperFailure(
            'invalid-request',
            'That event id is not in this session.',
            { sessionId: input.sessionId }
          )
        return {
          older: after !== null,
          newer: false,
          historyVersion,
          activeFrom: activeFromOf(view.compactions)
        }
      }
      const view = host.historySnapshot(id)
      const entryBound = input.entries
      if (view.historyRevision > pageRows || entryBound !== undefined)
        messageTail.firstUse(id)
      const historyVersion = view.version
      const activeFrom = activeFromOf(view.compactions)
      const epoch = view.epoch
      const pending = positionContinuations.get(id)
      const compatible =
        pending !== undefined &&
        pending.epoch === epoch &&
        pending.version === historyVersion
      if (pending !== undefined && !compatible) positionContinuations.delete(id)
      const head = rowEndSequence(view.historyRevision)
      if (head === undefined) throw sequenceCapacity(id)
      if (cursor !== undefined && (cursor.epoch !== epoch || cursor.seq > head))
        return {
          older: false,
          newer: false,
          historyVersion,
          activeFrom,
          epoch,
          through: head,
          reset: true as const
        }

      const raw = input.raw === true
      const types =
        entryBound !== undefined && input.types !== undefined
          ? [...input.types]
          : input.types
      const selection = { raw, ...(types === undefined ? {} : { types }) }
      const continuation =
        compatible &&
        input.messages === undefined &&
        cursor?.seq === pending.through &&
        pending.raw === raw &&
        isDeepStrictEqual(pending.types, types)
          ? pending
          : undefined
      // Transfer exclusive ownership of the mutable fold before any await.
      if (continuation !== undefined) positionContinuations.delete(id)
      const measureAfter = cursor !== undefined && input.messages === undefined
      const measured =
        pageStarted === undefined || measureAfter
          ? undefined
          : measureMessagePage(view, pageStarted)
      const pageView = measured?.view ?? {
        ...view,
        reading: foregroundRead()
      }
      let saved: Awaited<ReturnType<typeof sequenceCheckpoint>>
      if (cursor !== undefined && continuation === undefined) {
        const endCheckpoint = measured?.begin('checkpoint')
        try {
          saved = await sequenceCheckpoint(pageView, cursor.seq)
        } finally {
          endCheckpoint?.()
        }
      }
      const project =
        continuation?.project ??
        createSequencedProjection(
          checkpoint =>
            createSharedProjection(
              id,
              nameModel,
              reportRejectedEvent,
              undefined,
              checkpoint,
              true
            ),
          saved === undefined
            ? undefined
            : {
                projection: saved.projection,
                through: rowEndSequence(saved.row) ?? 0,
                lastSeq: saved.lastSeq ?? null,
                lastEntryId: saved.lastEntryId,
                overflow: false
              }
        )
      let lastCompletedTurn = continuation?.turn
      let anchor = saved?.anchor
      const window =
        input.messages === undefined
          ? undefined
          : recentWindow<Entry>(input.messages, { after: null })
      let windowLast: number | undefined
      let lastInWindowRow: number | undefined
      let delivered = 0
      let lastDelivered: number | undefined
      const fromRow =
        continuation === undefined ? (saved?.row ?? 0) : continuation.row
      const fullRead = cursor === undefined && window === undefined
      const pages = host.historyPages(pageView, {
        raw: raw ? true : 'slots',
        parts: !fullRead,
        ...(fromRow === 0
          ? {}
          : { after: { entry: fromRow, eventIndex: null } })
      })
      let resumed = continuation
      let afterRowsWalked = 0
      const { slice, away } = pageView.reading
      const guard = host.guardHistoryEpoch(id, epoch)
      const checkEpoch = () => {
        if (!guard.check())
          throw new HyperFailure(
            'other',
            'The conversation changed during the read.',
            { sessionId: id }
          )
      }
      let endReplay = measured?.begin('windowReplay')
      try {
        for (;;) {
          // A full read can finish delivering a page already materialized
          // from its snapshot. Check the epoch before reading another page.
          if (fullRead) checkEpoch()
          const page = resumed === undefined ? pages.next() : undefined
          if (page?.done) break
          if (measureAfter && pageStarted !== undefined && page !== undefined)
            afterRowsWalked += page.value.length
          // A page or catch-up read may pause after any row, and a capped one
          // retains only one release row across calls. A full read projects a
          // whole materialized page at a time.
          const groups =
            page === undefined
              ? [[]]
              : fullRead
                ? [page.value]
                : page.value.map(row => [row])
          for (const entries of groups) {
            const row =
              resumed?.entries.values() ?? project.iterate({ ...view, entries })
            resumed = undefined
            for (
              let entry: Entry | undefined = row.next().value;
              entry !== undefined;
              entry = row.next().value
            ) {
              if (entry.seq === undefined) throw sequenceCapacity(id)
              anchor = entry
              if (entry.type === 'turn.completed') lastCompletedTurn = entry
              if (window !== undefined) {
                if (
                  (cursor === undefined || entry.seq > cursor.seq) &&
                  deliversEntry(entry, selection) &&
                  window.push(entry)
                )
                  windowLast = entry.seq
                if (
                  windowLast !== undefined &&
                  Math.floor(windowLast / sequenceStride) ===
                    Math.floor(entry.seq / sequenceStride)
                )
                  lastInWindowRow = entry.seq
              } else if (
                (cursor === undefined || entry.seq > cursor.seq) &&
                deliversEntry(entry, selection)
              ) {
                if (lastDelivered !== undefined && delivered === entryBound) {
                  // The next matching entry proves there is another page.
                  checkEpoch()
                  admitRead()
                  if (
                    host.historySequenceHead(id).version === historyVersion &&
                    project.fitsRetainedBytes(
                      [entries, entry, lastCompletedTurn, types],
                      continuationBytes
                    )
                  ) {
                    // Finish only this release row. The preflight bounds the
                    // pending hold and input before pulling any more entries.
                    const remaining = [entry, ...row]
                    if (
                      !project.position().overflow &&
                      project.fitsRetainedBytes(
                        [remaining, lastCompletedTurn, types],
                        continuationBytes
                      )
                    )
                      positionContinuations.set(id, {
                        epoch,
                        version: historyVersion,
                        through: lastDelivered,
                        raw,
                        types,
                        project,
                        row: Math.floor(entry.seq / sequenceStride),
                        entries: remaining,
                        turn: lastCompletedTurn
                      })
                  }
                  return {
                    older: (cursor?.seq ?? 0) > 0,
                    newer: true,
                    historyVersion,
                    activeFrom,
                    epoch,
                    through: lastDelivered
                  }
                }
                if (!fullRead) checkEpoch()
                const back = away()
                if (fullRead) {
                  const result = onEntry(entry)
                  if (result && typeof result.then === 'function') {
                    await result
                    guard.assertOpen()
                  }
                } else await onEntry(entry)
                back()
                if (entryBound !== undefined) {
                  delivered++
                  lastDelivered = entry.seq
                }
              }
            }
            if (!fullRead) await slice()
          }
          await slice()
        }
        endReplay?.()
        endReplay = undefined
        const { through, overflow } = project.position()
        if (overflow) throw sequenceCapacity(id)
        const cachedHead = sequenceHeads.get(id)
        if (
          ((saved === undefined && continuation === undefined) ||
            project.position().lastSeq !== null) &&
          guard.check() &&
          (cachedHead === undefined ||
            cachedHead.view.epoch !== epoch ||
            cachedHead.view.historyRevision <= view.historyRevision)
        )
          sequenceHeads.set(id, {
            view,
            project,
            ...(anchor === undefined ? {} : { anchor }),
            ...(lastCompletedTurn === undefined
              ? {}
              : { turn: lastCompletedTurn })
          })
        if (window !== undefined) {
          const part = window.finish()
          if (part === undefined)
            throw new HyperFailure(
              'invalid-request',
              'That message id is not in this session.',
              { sessionId: input.sessionId }
            )
          const endDelivery = measured?.begin('delivery')
          for (const entry of part.entries) {
            checkEpoch()
            const back = away()
            await onEntry(entry)
            back()
            await slice()
          }
          endDelivery?.()
          measured?.finish(
            saved === undefined ? 'whole-walk' : 'prepared-index'
          )
          const last = part.entries.at(-1)?.seq
          const row =
            last === undefined ? undefined : Math.floor(last / sequenceStride)
          const pageThrough =
            row !== undefined && lastInWindowRow === last
              ? rowEndSequence(row)
              : last
          return {
            older: part.older || (cursor?.seq ?? 0) > 0,
            newer: part.newer,
            historyVersion,
            activeFrom,
            epoch,
            through: part.newer ? (pageThrough ?? cursor?.seq ?? 0) : through
          }
        }
        return {
          older: (cursor?.seq ?? 0) > 0,
          newer: false,
          historyVersion,
          activeFrom,
          epoch,
          through: lastDelivered ?? through
        }
      } finally {
        endReplay?.()
        pages.return(undefined)
        guard.close()
        if (measureAfter && pageStarted !== undefined) {
          const wallMs = performance.now() - pageStarted.clock
          if (wallMs >= 500) {
            const path =
              continuation !== undefined
                ? 'continuation'
                : saved === undefined
                  ? 'whole-walk reason=no-checkpoint'
                  : 'checkpoint'
            timedStoreWork('after-read', id, view.tail.incarnation)?.finish(
              `wallMs=${wallMs.toFixed(1)} path=${path} rowsWalked=${afterRowsWalked} fromRow=${fromRow} headRow=${view.historyRevision}`,
              {
                startedAt: pageStarted.wall,
                endedAt: Date.now(),
                elapsedMs: wallMs
              }
            )
          }
        }
      }
    }),
    async subscribe(input, listener) {
      admitRead()
      const id = asId(input.sessionId)
      if (!hasSession(id)) history(input.sessionId)
      const fromEnd = input.after === 'end'
      const requested =
        input.after !== null && typeof input.after === 'object'
          ? conversationCursorSchema.parse(input.after)
          : undefined
      const head =
        fromEnd || requested !== undefined
          ? host.historySequenceHead(id)
          : undefined
      const through =
        head === undefined ? undefined : rowEndSequence(head.tail.entry)
      if (head !== undefined && through === undefined)
        throw sequenceCapacity(id)
      const position =
        head === undefined
          ? undefined
          : {
              epoch: head.epoch,
              through: through ?? 0
            }
      const cursor =
        fromEnd && position !== undefined
          ? { epoch: position.epoch, seq: position.through }
          : requested
      if (
        cursor !== undefined &&
        position !== undefined &&
        (cursor.epoch !== position.epoch || cursor.seq > position.through)
      ) {
        const reset = { ...position, reset: true as const }
        await input.onPosition?.(reset)
        return Object.assign(() => {}, reset)
      }
      if (!fromEnd && position !== undefined) await input.onPosition?.(position)
      const after =
        !fromEnd && typeof input.after === 'string' ? input.after : null
      const raw = input.raw ?? false
      // The set it joins is taken in the join tick, never earlier: another
      // subscription may create or replace it while this one replays.
      let joined: Set<Subscription> | undefined
      let removed = false
      let subscription: Subscription | undefined
      let lastCursor: ConversationCursor | null = null
      const epochGuard =
        cursor === undefined
          ? undefined
          : host.guardHistoryEpoch(id, cursor.epoch)
      subscription = subscribeEntries({
        raw,
        ...(input.types === undefined ? {} : { types: input.types }),
        ...(cursor !== undefined ? { afterSequence: cursor.seq } : {}),
        after,
        async listener(entry, away) {
          const deliver = async () => {
            const restored = publicEntry(
              raw ? restoreRawSlot(id, entry) : entry
            )
            const back = away()
            await listener(restored)
            back()
          }
          if (cursor === undefined) return deliver()
          if (!epochGuard?.check()) {
            subscription?.drop?.('epoch-changed')
            return
          }
          if (entry.seq === undefined) {
            subscription?.drop?.('sequence-capacity')
            return
          }
          await deliver()
          lastCursor = { epoch: cursor.epoch, seq: entry.seq }
        },
        initial: [],
        more: true,
        onDrop(drop) {
          input.onDrop?.(cursor === undefined ? drop : { ...drop, lastCursor })
        },
        onError(error) {
          options.report?.({
            message: error instanceof Error ? error.message : String(error),
            sessionId: input.sessionId,
            error
          })
        },
        onIdle() {
          // A position catch-up stays pinned until it closes. Only an end
          // watch drops its stores while it waits for the next delivery.
          if (fromEnd) epochGuard?.release()
        },
        remove() {
          removed = true
          epochGuard?.close()
          replaying.get(input.sessionId)?.delete(sub)
          if (joined === undefined || subscription === undefined) return
          joined.delete(subscription)
          if (
            joined.size === 0 &&
            subscriptions.get(input.sessionId) === joined
          )
            subscriptions.delete(input.sessionId)
        }
      })
      const sub = subscription
      const join = (): void => {
        if (cursor !== undefined) endAdmissions.set(sub, cursor)
        joined = subscriptions.get(input.sessionId) ?? new Set<Subscription>()
        subscriptions.set(input.sessionId, joined)
        joined.add(sub)
      }
      if (fromEnd && cursor !== undefined && position !== undefined) {
        join()
        try {
          await input.onPosition?.(position)
        } catch (error) {
          sub.close()
          throw error
        }
        sub.finishInitial()
        return Object.assign(sub.close, position)
      }
      // Until it joins, deleting the session closes it from here.
      const waiting = replaying.get(input.sessionId) ?? new Set<Subscription>()
      replaying.set(input.sessionId, waiting)
      waiting.add(sub)
      const deliver = async (entries: Entry[]) => {
        if (removed)
          throw new HyperFailure('cancelled', 'The subscription ended.', {
            sessionId: input.sessionId
          })
        sub.appendInitial(entries)
        await sub.caughtUp()
      }
      const done = messageTail.foreground(id)
      messageTail.firstUse(id)
      try {
        // The replay goes to this subscription alone, a page at a time; live
        // entries reach it only once it has caught up and joined below.
        const replayed = await replay(
          input.sessionId,
          {
            after,
            live: after === null,
            ...(cursor === undefined ? {} : { afterSequence: cursor.seq }),
            ...(input.types === undefined ? {} : { types: input.types })
          },
          deliver
        )
        if (!replayed.found)
          throw new HyperFailure(
            'invalid-request',
            'That event id is not in this session.',
            { sessionId: input.sessionId }
          )
        let state: Awaited<ReturnType<typeof catchUp>> = replayed
        for (;;) {
          if (epochGuard !== undefined && !epochGuard.check()) {
            sub.drop?.('epoch-changed')
            return Object.assign(sub.close, position)
          }
          // Page through what was saved meanwhile, a replacement included.
          state = await catchUp(input.sessionId, state, deliver)
          if (state === undefined) {
            sub.protocolError()
            return Object.assign(sub.close, position)
          }
          if (removed || phase !== 'open') {
            // Leaving the replaying set closes it too, so a later sweep has
            // nothing to miss and its listener gets nothing more.
            sub.close()
            return Object.assign(sub.close, position)
          }
          // In one tick from here: the remainder since the last page, the
          // shared live state brought to the same tail, then the join. Rows
          // are read here only when at most a page remains on the same
          // incarnation; anything more goes back to the paged catch-up.
          const running = liveCatchUps.get(input.sessionId)
          if (running !== undefined) {
            await running
            continue
          }
          let more: ReturnType<KeeperHost['readLiveHistory']> | undefined
          try {
            more = host.readLiveHistoryNear(id, state.tail, pageRows, true)
          } catch (cause) {
            throw unreadable(input.sessionId, cause)
          }
          if (more === undefined || host.historyEpoch(id) !== state.epoch)
            continue
          const project = state.project
          const entries = [
            ...createSequencedProjection(() => project).iterate(more)
          ]
          sub.appendInitial(entries)
          state = {
            epoch: state.epoch,
            tail: more.tail,
            last: entries.at(-1) ?? state.last,
            project: state.project
          }
          const shared = liveReads.get(input.sessionId)
          if (shared !== undefined && shared.epoch !== state.epoch) {
            catchUpLive(input.sessionId, shared)
            continue
          }
          if (shared !== undefined) {
            // The shared state catches up through publishing, never with a
            // whole-log read here: on another incarnation or more than a page
            // behind, publish, hand the loop back, and try the join again.
            if (
              shared.tail.incarnation !== state.tail.incarnation ||
              shared.tail.entry > state.tail.entry ||
              state.tail.entry - shared.tail.entry > pageRows
            ) {
              publishLater(input.sessionId)
              await new Promise<void>(resolve => setImmediate(resolve))
              continue
            }
            if (shared.tail.entry < state.tail.entry)
              advanceHistory(input.sessionId, state.tail.entry)
            const advanced = liveReads.get(input.sessionId)
            if (
              advanced !== undefined &&
              (advanced.tail.incarnation !== state.tail.incarnation ||
                advanced.tail.entry !== state.tail.entry)
            )
              continue
            if (advanced === undefined)
              liveReads.set(input.sessionId, {
                epoch: state.epoch,
                tail: state.tail,
                project: state.project,
                anchor: state.last
              })
          } else
            liveReads.set(input.sessionId, {
              epoch: state.epoch,
              tail: state.tail,
              project: state.project,
              anchor: state.last
            })
          break
        }
      } catch (error) {
        // Ended meanwhile (its listener failed, or the session was deleted):
        // it already closed, so it ends quietly as a joined one would.
        const ended = removed
        sub.close()
        if (ended) return Object.assign(sub.close, position)
        throw error
      } finally {
        done()
        waiting.delete(sub)
        if (waiting.size === 0 && replaying.get(input.sessionId) === waiting)
          replaying.delete(input.sessionId)
      }
      sub.finishInitial()
      if (phase !== 'open') sub.close()
      if (!removed) {
        join()
        // Drain anything committed after the catch-up, including a replacement.
        publishLater(input.sessionId)
      }
      return Object.assign(subscription.close, position)
    },
    async answerQuestion(input) {
      if (phase !== 'open') throw releasedFolder()
      const sessionId = asId(input.sessionId)
      const providerId = host.sessionSnapshot({ sessionId }).definition
        .providerId
      if (services.metadata(providerId)?.support.questions === false)
        throw unsupportedByProvider(
          providerId,
          'questions',
          `${providerId} does not ask questions.`,
          sessionId
        )
      const attaching = host.reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      return host.duringWork(() => routing.answer(input))
    },
    async declineQuestion(input) {
      if (phase !== 'open') throw releasedFolder()
      const sessionId = asId(input.sessionId)
      const providerId = host.sessionSnapshot({ sessionId }).definition
        .providerId
      if (services.metadata(providerId)?.support.questions === false)
        throw unsupportedByProvider(
          providerId,
          'questions',
          `${providerId} does not ask questions.`,
          sessionId
        )
      const attaching = host.reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      return host.duringWork(() => routing.decline(input))
    },
    async compact(input) {
      if (phase !== 'open') throw releasedFolder()
      await waitForStartupRecovery(asId(input.sessionId))
      if (input.commandId !== undefined)
        assertIdentifier(input.commandId, 'The command id is not valid.')
      const sessionId = asId(input.sessionId)
      const providerId = host.sessionSnapshot({ sessionId }).definition
        .providerId
      const support = services.metadata(providerId)?.support.compaction
      if (support === undefined || support === false)
        throw unsupportedByProvider(
          providerId,
          'compaction',
          `${providerId} has no compaction to ask for.`,
          sessionId
        )
      if (input.instructions === '')
        throw new HyperFailure(
          'invalid-request',
          'Compaction instructions cannot be empty.',
          { sessionId }
        )
      if (input.instructions !== undefined && !support.instructions)
        throw unsupportedByProvider(
          providerId,
          'compaction',
          `${providerId} takes no compaction instructions.`,
          sessionId
        )
      return compact(
        host,
        {
          sessionId,
          id: input.commandId ?? createId(),
          ...(input.instructions === undefined
            ? {}
            : { instructions: input.instructions })
        },
        () => phase !== 'open'
      )
    },
    async answerApproval(input) {
      if (phase !== 'open') throw releasedFolder()
      const commandId = input.commandId ?? createId()
      assertIdentifier(commandId, 'The command id is not valid.')
      const sessionId = asId(input.sessionId)
      const response = input.response !== undefined
      if (response === (input.choiceId !== undefined))
        throw new HyperFailure(
          'invalid-request',
          'Give one approval choice or JSON response.',
          { sessionId }
        )
      if (input.note !== undefined && (response || input.note.length === 0))
        throw new HyperFailure(
          'invalid-request',
          response
            ? 'A note goes with a choice, not with a JSON response.'
            : 'A note cannot be empty.',
          { sessionId }
        )
      if (input.content !== undefined && response)
        throw new HyperFailure(
          'invalid-request',
          'Content goes with a choice, not with a JSON response.',
          { sessionId }
        )
      const attaching = host.reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      const id = input.approvalId as RequestId
      // A subscriber can see an approval before the pump has opened it.
      await host.requestExposed(sessionId, id)
      const entries = commandLog(sessionId, commandId)
      const approvalEntries = indexedEntries(
        sessionId,
        host.approvalEvents(sessionId, input.approvalId)
      )
      checkCommandKind(entries, commandId, 'approve', sessionId)
      const intent = entries.find(
        entry =>
          entry.type === 'command' &&
          entry.command === 'approve' &&
          entry.state === 'intent' &&
          entry.commandId === commandId
      )
      if (
        intent?.type === 'command' &&
        intent.command === 'approve' &&
        intent.state === 'intent' &&
        (intent.approvalId !== input.approvalId ||
          intent.choiceId !== input.choiceId ||
          intent.note !== input.note ||
          !isDeepStrictEqual(intent.content, input.content) ||
          !isDeepStrictEqual(intent.response, input.response))
      )
        throw new HyperFailure(
          'invalid-request',
          'That command id was already used for a different request.',
          { sessionId, refusal: 'command-id-conflict' }
        )
      const prior = approvalEntries.findLast(
        entry =>
          entry.type === 'approval.resolved' &&
          entry.approvalId === input.approvalId
      )
      const cached = entries.findLast(
        entry =>
          entry.type === 'command' &&
          entry.command === 'approve' &&
          entry.state === 'settled' &&
          entry.commandId === commandId
      )
      if (
        cached?.type === 'command' &&
        cached.state === 'settled' &&
        cached.outcome === 'failed' &&
        cached.failure !== undefined
      )
        throw new HyperFailure(cached.failure.kind, cached.failure.message, {
          sessionId,
          ...cached.failure
        })
      if (approvals.has(id)) throw closedApproval(sessionId)
      if (prior?.type === 'approval.resolved') {
        if (intent !== undefined) {
          const receipt = await host.answerReceipt(sessionId, commandId)
          if (
            receipt?.disposition === 'rejected' &&
            receipt.refused !== undefined
          )
            throw operationFailure(receipt.refused, {
              sessionId,
              cause: receipt.refused.detail ?? receipt.refused
            })
          return { outcome: prior.outcome }
        }
        throw closedApproval(sessionId)
      }
      const request = approvalEntries.find(
        entry =>
          entry.type === 'approval.requested' &&
          entry.approvalId === input.approvalId
      )
      if (
        request?.type !== 'approval.requested' ||
        !pending.get(sessionId)?.has(id)
      )
        throw closedApproval(sessionId)
      const choice = request.choices.find(item => item.id === input.choiceId)
      if (!response && choice === undefined)
        throw new HyperFailure(
          'invalid-request',
          "That isn't one of this request's choices.",
          { sessionId }
        )
      if (choice?.unavailable !== undefined)
        throw new HyperFailure('invalid-request', choice.unavailable.reason, {
          sessionId
        })
      if (
        input.note !== undefined &&
        !(choice?.effect === 'decline' && choice.takesNote === true)
      )
        throw new HyperFailure(
          'invalid-request',
          'That choice does not take a note.',
          { sessionId }
        )
      if (
        input.content !== undefined &&
        !(choice?.effect === 'approve' && choice.contentSchema !== undefined)
      )
        throw new HyperFailure(
          'invalid-request',
          'That choice does not take content.',
          { sessionId }
        )
      const attempt: ApprovalAttempt = {
        commandId,
        sessionId,
        ...(choice === undefined ? {} : { choice }),
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.content === undefined ? {} : { content: input.content }),
        response,
        result: Promise.withResolvers()
      }
      void attempt.result.promise.catch(() => undefined)
      approvals.set(id, attempt)
      try {
        if (intent === undefined)
          append(
            sessionId,
            makeEntry(
              sessionId,
              {
                type: 'command',
                command: 'approve',
                state: 'intent',
                commandId,
                approvalId: id,
                ...(input.response === undefined
                  ? {
                      choiceId: input.choiceId,
                      ...(input.note === undefined ? {} : { note: input.note }),
                      ...(input.content === undefined
                        ? {}
                        : { content: input.content })
                    }
                  : { response: input.response })
              },
              eventId(`approval/intent/${sessionId}/${commandId}`)
            )
          )
        const sent = await host.send({
          sessionId,
          id: commandId,
          command: {
            type: 'answer',
            request: id,
            answer:
              input.response !== undefined
                ? { response: input.response }
                : input.note !== undefined
                  ? { choiceId: input.choiceId, note: input.note }
                  : input.content !== undefined
                    ? { choiceId: input.choiceId, content: input.content }
                    : input.choiceId
          }
        })
        if (
          sent.refused !== undefined &&
          (sent.disposition === 'rejected' ||
            (response &&
              sent.delivery === 'not-written' &&
              !['turn-ended', 'request-closed', 'connection-closed'].includes(
                sent.refused.code
              )))
        ) {
          attempt.failure = operationFailure(sent.refused, {
            sessionId,
            cause: sent.refused.detail ?? sent.refused
          })
          throw attempt.failure
        }
        if (sent.delivery === 'not-written') {
          const ended = sent.refused?.code === 'turn-ended'
          closeApproval(sessionId, id, ended ? 'turn-ended' : 'not-delivered')
          pending.get(sessionId)?.delete(id)
        } else if (sent.delivery === 'unknown' || sent.delivery === 'partial') {
          closeApproval(sessionId, id, 'disconnect')
          pending.get(sessionId)?.delete(id)
        } else if (sent.refused !== undefined) reject(sent.refused, sessionId)
        const result = { outcome: await attempt.result.promise }
        append(
          sessionId,
          makeEntry(
            sessionId,
            {
              type: 'command',
              command: 'approve',
              state: 'settled',
              commandId,
              result: {
                ...result,
                result:
                  result.outcome === 'approved' ||
                  result.outcome === 'declined' ||
                  result.outcome === 'responded'
                    ? 'answered'
                    : result.outcome
              }
            },
            eventId(`approval/result/${sessionId}/${commandId}`)
          )
        )
        return result
      } catch (error) {
        if (attempt.failure !== undefined)
          append(
            sessionId,
            makeEntry(
              sessionId,
              {
                type: 'command',
                command: 'approve',
                state: 'settled',
                commandId,
                outcome: 'failed',
                failure: {
                  ...failureFields(attempt.failure),
                  cause: savedFailureCause(attempt.failure.cause)
                }
              },
              eventId(`approval/result/${sessionId}/${commandId}`)
            )
          )
        throw error
      } finally {
        approvals.delete(id)
      }
    },

    async stop(input) {
      if (phase === 'detached' || phase === 'closed') throw releasedFolder()
      const { sessionId, commandId = createId() } = input
      assertIdentifier(commandId, 'The command id is not valid.')
      const entries = commandLog(sessionId, commandId)
      checkCommandKind(entries, commandId, 'stop', sessionId)
      const previous = entries.findLast(
        entry =>
          entry.type === 'command' &&
          entry.state === 'settled' &&
          entry.command === 'stop' &&
          entry.commandId === commandId
      )
      if (
        previous?.type === 'command' &&
        previous.state === 'settled' &&
        previous.command === 'stop' &&
        'result' in previous &&
        previous.result !== undefined
      )
        return previous.result
      const key = `${sessionId}/${commandId}`
      const existing = stops.get(key)
      if (existing !== undefined) return existing
      const session = asId(sessionId)
      const catchingUp = startupRecovery.has(session)
      const heldRecovery =
        routing.hasWaitingRecoverySend(sessionId) ||
        ((catchingUp ||
          host.sessionSnapshot({ sessionId: session }).agentGone) &&
          (routing.hasWaitingMessages(sessionId) ||
            (catchingUp && host.hasHeldDeferredCommands(session))))
      if (heldRecovery) {
        routing.cancelWaitingSends(sessionId)
        routing.hold(sessionId, commandId)
      }
      const attaching = host.reattachDeferred(session)
      if (attaching !== undefined) await attaching
      if (stoppingAll !== undefined || phase !== 'open') throw releasedFolder()
      const joined = stops.get(key)
      if (joined !== undefined) return joined
      const priorIntent = entries.some(
        entry =>
          entry.type === 'command' &&
          entry.command === 'stop' &&
          entry.state === 'intent' &&
          entry.commandId === commandId
      )
      const waitForStoppedWork = host.stopBarrier(session, commandId)
      const queuedAtStop = host.hasPendingSteer(session)
      const wasOpen =
        host.sessionSnapshot({ sessionId: session }).activeTurnId !== null
      const settle = (outcome: 'idle' | 'stopped'): void => {
        append(
          sessionId,
          makeEntry(
            sessionId,
            {
              type: 'command',
              state: 'settled',
              command: 'stop',
              commandId,
              result: outcome
            },
            eventId(`stop/${sessionId}/${commandId}`)
          )
        )
      }
      const noteStopIntent = (): void => {
        // A Stop repeated after an earlier attempt failed has it already.
        if (
          host.hasHistoryEvent(
            session,
            eventId(`stop/intent/${sessionId}/${commandId}`)
          )
        )
          return
        append(
          sessionId,
          makeEntry(
            sessionId,
            {
              type: 'command',
              command: 'stop',
              state: 'intent',
              commandId
            },
            eventId(`stop/intent/${sessionId}/${commandId}`)
          )
        )
      }
      // An earlier attempt with this id that saved no interrupt
      // interrupted no turn: this one decides afresh.
      const { entry: earlier } = priorIntent
        ? await host.readCommand(session, commandId)
        : { entry: null }
      if (priorIntent && earlier !== null) {
        const entry = earlier
        if (
          entry.command.type !== 'interrupt' ||
          entry.result?.delivery !== 'written' ||
          entry.result.refused !== undefined
        )
          throw new HyperFailure(
            'other',
            'The earlier Stop delivery outcome is unknown.',
            { sessionId }
          )
        await waitForStoppedWork(entry.owningTurnId)
        if (phase !== 'open') throw releasedFolder()
        settle('stopped')
        return 'stopped'
      }
      // A send the host has not seen as a turn yet. The queue is held first,
      // so the pump refuses that prompt if it has not encoded it; a prompt
      // it has written is stopped once its turn opens, below.
      const inFlight =
        wasOpen || queuedAtStop ? [] : routing.sendsInFlight(sessionId)
      const sendInFlight = inFlight.length > 0
      // Whether this Stop holds the queue; an idle Stop lets go again.
      let held = heldRecovery
      if (sendInFlight) {
        noteStopIntent()
        routing.hold(sessionId, commandId)
        held = true
      }
      if (
        !wasOpen &&
        !queuedAtStop &&
        host.cancelWaitingPrompt(session, commandId)
      ) {
        routing.cancelWaitingSends(session)
        if (!sendInFlight) {
          noteStopIntent()
          routing.hold(sessionId, commandId)
        }
        settle('stopped')
        return 'stopped'
      }
      // An act-now send can be waiting inside the routing lock for this same
      // turn. Cancel that wait before taking the lock to interrupt the turn.
      const interruptedOpening = sendInFlight || host.hasPendingPrompt(session)
      if (interruptedOpening) routing.cancelWaitingSends(sessionId)
      const interrupt = async () => {
        if (phase === 'detached' || phase === 'closed') throw releasedFolder()
        let snapshot = host.sessionSnapshot({ sessionId: session })
        // The send that held the lock may have written its prompt: wait for
        // its turn, which the commit opens, and stop that. A prompt the
        // harness rejects opens none.
        if (
          snapshot.activeTurnId === null &&
          !wasOpen &&
          !queuedAtStop &&
          host.hasPendingPrompt(session)
        ) {
          await host.waitForPendingPrompt(session)
          snapshot = host.sessionSnapshot({ sessionId: session })
        }
        // With no turn to stop, the Stop still stopped something if it kept
        // one of those sends from being written.
        // A send still running here has not got the lock yet, and its next
        // check finds the Stop and cancels it.
        const cancelledSend =
          snapshot.activeTurnId === null &&
          inFlight.some(send => send.ended !== 'other')
        const outcome: 'idle' | 'stopped' =
          snapshot.activeTurnId === null &&
          !wasOpen &&
          !queuedAtStop &&
          !cancelledSend &&
          !heldRecovery
            ? 'idle'
            : 'stopped'
        if (sendInFlight) {
          if (snapshot.activeTurnId !== null)
            routing.stopping(sessionId, snapshot.activeTurnId)
        } else if (outcome === 'stopped' || interruptedOpening) {
          if (!interruptedOpening) routing.cancelWaitingSends(sessionId)
          noteStopIntent()
          if (!held)
            routing.hold(
              sessionId,
              commandId,
              snapshot.activeTurnId ?? undefined
            )
          held = true
        }
        if (snapshot.activeTurnId !== null || queuedAtStop) {
          const requests = pending.get(sessionId)
          for (const request of requests?.values() ?? []) {
            if (
              request.what.kind !== 'approval' ||
              request.what.origin.turnId === null ||
              (request.what.origin.owningTurnId ??
                request.what.origin.turnId) !== snapshot.activeTurnId
            )
              continue
            closeApproval(sessionId, request.id, 'stop')
            requests?.delete(request.id)
          }
          const result = await host.send({
            sessionId: session,
            id: commandId,
            command: { type: 'interrupt', reason: 'stop' },
            owningTurnId: snapshot.activeTurnId
          })
          if (
            result.refused !== undefined &&
            result.refused.code !== 'turn-ended'
          )
            reject(result.refused, sessionId)
        }
        return { outcome, turnId: snapshot.activeTurnId }
      }
      const operation = (async () => {
        if (interruptedOpening) await host.waitForPendingPrompt(session)
        const { outcome, turnId } = await (wasOpen || queuedAtStop
          ? interrupt()
          : routing.serializeSession(sessionId, interrupt))
        if (turnId !== null || queuedAtStop) await waitForStoppedWork(turnId)
        if (phase !== 'open') throw releasedFolder()
        // Nothing was stopped, so nothing stays held, as after any idle Stop.
        // An earlier attempt with this id may have held it too.
        if (outcome === 'idle' && (held || priorIntent))
          await routing.releaseStop(sessionId, commandId)
        settle(outcome)
        return outcome
      })()
      stops.set(key, operation)
      try {
        return await operation
      } finally {
        stops.delete(key)
      }
    },
    stopEverything,
    detach,
    async close({ signal }: StopWait = {}) {
      if (phase === 'closed') return
      if (closing !== undefined)
        return host.whileStopping(
          null,
          signal,
          () => closing ?? Promise.resolve()
        )
      routing.clearQueueRetries()
      services.cancel()
      releaseShell()
      const tailClosed = messageTail.close()
      const task = (async () => {
        await tailClosed
        await releasing
        if (phase === 'open') {
          try {
            await startStopEverything()
          } finally {
            await detach()
          }
        }
        host.clearHistoryEpochs()
        sequenceHeads.clear()
        positionContinuations.clear()
        phase = 'closed'
        for (const listeners of [
          ...subscriptions.values(),
          ...replaying.values()
        ]) {
          for (const listener of [...listeners]) listener.close()
        }
      })()
      closing = task
      try {
        await host.whileStopping(null, signal, () => task)
      } finally {
        closing = undefined
      }
    }
  }
  reportStartup()
  setImmediate(() => recoveryReady.resolve())
  // The window timer starts only once the manager has opened.
  background?.start()
  return manager
}
