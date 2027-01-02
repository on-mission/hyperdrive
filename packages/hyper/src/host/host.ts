import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { CommandList } from '../events/commands.js'
import type { ReaderCache } from '../events/reader-cache.js'
import type { Failure, JsonValue, SessionId } from '../events/values.js'
import { HyperFailure, operationFailure } from '../failure.js'
import type { Incarnation, RequestId } from '../keeper/record.js'
import { prepareBootId } from '../platform/boot-id.js'
import type {
  Command,
  CommandsResult,
  OpenRequest,
  AnyProvider as Provider,
  ResourceResult,
  ToolCallAnswer,
  WorkRequest,
  WorkResult
} from '../providers/contract.js'
import { findProvider } from '../providers/contract.js'
import { noteProgress } from './agent/ended-or-wait.js'
import {
  createAgentRunner,
  type GoalReplies,
  type HostHooks,
  type LiveAgent
} from './agent/live.js'
import { ephemeralConversationLost } from './agent/missing-resume.js'
import { createKeeperProcesses } from './agent/process.js'
import { createAllSessions } from './all-sessions.js'
import { createAbandonReplacement } from './change/abandon-replacement.js'
import { createAttach } from './change/attach.js'
import { createCarryOutReplacement } from './change/carry-out-replacement.js'
import type { ChangeContext } from './change/context.js'
import { createSessionFactory } from './change/create.js'
import { createDelete } from './change/delete.js'
import { createEnsure } from './change/ensure.js'
import { createExclusive } from './change/exclusively.js'
import { createExitRetries } from './change/exit-retries.js'
import { createFork } from './change/fork.js'
import { createForkSource } from './change/fork-source.js'
import { createLaunchAgent } from './change/launch-agent.js'
import { createReplace } from './change/replace.js'
import { createRestart } from './change/restart.js'
import { createScratch } from './change/scratch.js'
import { createTakeAway, type TakeAway } from './change/take-away.js'
import { blocksDelivery, requestHoldsSession } from './commands.js'
import { prepareDerivedFile } from './derived-file.js'
import { createSessionFiles } from './files/session-files.js'
import { createSessionHistory } from './files/session-history.js'
import { createSessionList } from './files/session-list.js'
import { createSessionLookup } from './files/session-lookup.js'
import {
  type SavedSnapshotTiming,
  savedSnapshot,
  savedViewSnapshot
} from './files/session-snapshot.js'
import { createGates } from './gates.js'
import { createLifecycle } from './lifecycle.js'
import type { McpOutput } from './pump.js'
import { createRoster } from './roster.js'
import { createReceipts } from './send/receipt.js'
import { createSend } from './send/send.js'
import { createSteers } from './send/steer.js'
import { createWaits } from './send/waits.js'
import {
  type DurableSessionStore,
  storeBusyTimeoutMs
} from './session-store.js'
import { createStopSignals } from './stop-signals.js'
import type { StoreSlice } from './store-work.js'
import { versionsInUse } from './versions-in-use.js'

export type { AttachResult } from './all-sessions.js'
export type KeeperHostOptions = HostHooks & {
  readonly startupRecovery?: (sessionId: SessionId) => Promise<void> | undefined
  readonly directory: string
  readonly socketRoot: string
  readonly keeperBinary: string
  readonly nodeBinary: string
  readonly providers: readonly Provider[]
}

export const createKeeperHost = (options: KeeperHostOptions) => {
  // The first message index opened needs it. Startup does not wait for it.
  void prepareBootId()
  const providerFor = (id: string) => findProvider(options.providers, id)
  const sessionsRoot = join(options.directory, 'sessions')
  const files = createSessionFiles({
    sessionsRoot,
    ...(options.report === undefined
      ? {}
      : { report: (message: string) => options.report?.({ message }) })
  })
  const list = createSessionList(files, sessionsRoot)
  // Bound after the roster exists. A watch reuses that store instead of
  // opening the same session file again.
  let attachedStore = (
    _sessionId: SessionId
  ): DurableSessionStore<JsonValue> | undefined => undefined
  const history = createSessionHistory(files, options.report, sessionId =>
    attachedStore(sessionId)
  )
  const lookup = createSessionLookup(files)
  const lifecycle = createLifecycle(options.directory)
  const processes = createKeeperProcesses({
    keeperBinary: options.keeperBinary,
    nodeBinary: options.nodeBinary,
    socketRoot: options.socketRoot,
    ownsFolder: lifecycle.ownsFolder
  })
  const roster = createRoster<LiveAgent>()
  attachedStore = sessionId => roster.get(sessionId)?.store
  const gates = createGates()
  const goalReplies: GoalReplies = new Map()
  const exitRetries = createExitRetries({
    attachOne: (sessionId, signal) => attach.attachOne(sessionId, signal),
    processes,
    lifecycle,
    onFailure: options.onFailure
  })
  const runner = createAgentRunner({
    goalReplies,
    exitRetries,
    hooks: options,
    files,
    roster,
    gates,
    lifecycle,
    processes,
    socketRoot: options.socketRoot,
    nodeBinary: options.nodeBinary
  })
  const stopSignals = createStopSignals()
  const context: ChangeContext = {
    directory: options.directory,
    socketRoot: options.socketRoot,
    nodeBinary: options.nodeBinary,
    hooks: options,
    providerFor,
    files,
    history,
    processes,
    roster,
    gates,
    lifecycle,
    runner,
    stopSignals
  }
  const endAgent = createTakeAway(context)
  const takeAway: TakeAway = (directory, sessionId, slot, diagnostic) => {
    const end = () => endAgent(directory, sessionId, slot, diagnostic)
    // Ending a replacement's candidate says nothing about the active agent.
    return slot === 'candidate' ? end() : exitRetries.takeOver(sessionId, end)
  }
  const launchAgent = createLaunchAgent(context)
  const change = createExclusive(context)
  const abandonment = createAbandonReplacement(context, takeAway)
  const attach = createAttach(context, takeAway, abandonment, exitRetries)
  const forkConversation = createFork(context)
  const carryOut = createCarryOutReplacement({
    context,
    takeAway,
    launchAgent,
    attach,
    forkConversation,
    abandonment
  })
  const restartAgent = createRestart({
    context,
    change,
    takeAway,
    launchAgent
  })
  const ensureAgent = createEnsure({
    context,
    attach,
    restartAgent,
    abandonment
  })
  const forkSource = createForkSource({
    context,
    ensureAgent,
    forkConversation
  })
  const createSession = createSessionFactory({
    context,
    attach,
    forkSource,
    takeAway,
    launchAgent
  })
  const replacement = createReplace({
    context,
    ensureAgent,
    carryOut,
    abandonment
  })
  const deleteScratch = createScratch(context, attach, takeAway)
  const deletion = createDelete({ context, change, takeAway })
  const allSessions = createAllSessions({
    sessionsRoot,
    files,
    roster,
    gates,
    lifecycle,
    processes,
    attach,
    takeAway,
    gone: runner.gone
  })
  const interactiveRequest = (sessionId: SessionId) =>
    [...(roster.get(sessionId)?.requests.values() ?? [])].find(blocksDelivery)
      ?.kind

  const withReaderStore = <T>(
    sessionId: SessionId,
    read: (store: DurableSessionStore<JsonValue>) => T
  ): T => {
    const live = roster.get(sessionId)
    return live === undefined
      ? files.withActive(sessionId, read)
      : read(live.store)
  }

  /** Has sends waiting on the agent look again, after a Stop or a hold. */
  const recheckWaits = (sessionId: SessionId): void => {
    const live = roster.get(sessionId)
    if (live !== undefined) noteProgress(live)
  }

  const releaseHeldQueue = (sessionId: SessionId): void => {
    if (lifecycle.phase() === 'live' && gates.release(sessionId)) {
      roster.get(sessionId)?.commands.notify()
    }
  }

  const receipts = createReceipts({ lookup, files, roster, lifecycle })
  const steers = createSteers({ lookup, history, roster, lifecycle })
  const waits = createWaits({ roster })
  const sender = createSend({
    files,
    gates,
    lifecycle,
    roster,
    receipts,
    steers,
    interactiveRequest,
    ensureAgent,
    restart: restartAgent,
    resend: input => host.send(input),
    releaseHeldQueue,
    goalReplies
  })
  /**
   * Writes one MCP read to the session's running agent and waits for the
   * fold's answer that `pick` takes. Null when the agent is not running,
   * or ends before it answers.
   */
  const askMcp = async <T>(
    sessionId: SessionId,
    command: Extract<Command, { type: 'read-resource' | 'call-tool' }>,
    pick: (output: McpOutput) => T | undefined,
    signal?: AbortSignal
  ): Promise<T | { refused: Failure } | null> => {
    const attaching = reattachDeferred(sessionId)
    if (attaching !== undefined) await attaching
    const live = roster.get(sessionId)
    if (live === undefined) return null
    const id = `mcp/${randomUUID()}`
    const reply = Promise.withResolvers<T>()
    const aborted = Promise.withResolvers<null>()
    const onAbort = (): void => aborted.resolve(null)
    signal?.addEventListener('abort', onAbort, { once: true })
    live.mcpReplies.set(id, output => {
      const answer = pick(output)
      if (answer !== undefined) reply.resolve(answer)
    })
    try {
      signal?.throwIfAborted()
      const written = await live.commands.send(id, command, null)
      if (written.refused !== undefined) return { refused: written.refused }
      const answer = await Promise.race([
        reply.promise,
        aborted.promise,
        live.result.then(() => null)
      ])
      signal?.throwIfAborted()
      return answer
    } finally {
      live.mcpReplies.delete(id)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  const attachDeferred = (sessionId: SessionId) =>
    lifecycle.phase() === 'live' && attach.deferred(sessionId)
      ? // Shared by every call that needs it, so no one call's signal ends it.
        lifecycle.runWith(lifecycle.hostSignal(), () =>
          attach.attachOne(sessionId, lifecycle.hostSignal())
        )
      : undefined

  // Unlike ensureAgent, this only connects to a Keeper that was left
  // running during startup. The same attach attempt serves concurrent calls.
  const reattachDeferred = (sessionId: SessionId) =>
    options.startupRecovery?.(sessionId) ??
    attachDeferred(sessionId)?.then(result => {
      if (result.state === 'failed')
        throw operationFailure(result.detail.failure, {
          sessionId,
          cause: result.detail.error
        })
    })

  const prepareHistory = (sessionId: SessionId) =>
    lifecycle.track(
      (async () => {
        if (!lifecycle.ownsFolder() || !lifecycle.acceptsCommands())
          throw new HyperFailure(
            'hyper-unavailable',
            'Keeper host is not admitting work.',
            { sessionId }
          )
        const signal = lifecycle.hostSignal()
        await files.prepareHistory(sessionId, signal)
        await attachDeferred(sessionId)
      })()
    )

  const host = {
    prepareHistory,
    reattachDeferred,
    ensureAgent,
    duringWork: lifecycle.duringWork,
    interactiveRequest,
    cleanupWork: <T>(
      action: () => Promise<T>,
      signal: AbortSignal = lifecycle.hostSignal()
    ) => lifecycle.runWith(signal, action),
    stopAll: allSessions.stopAll,
    /** Runs a call that may stop agents of one session, or of every session (null), under the caller's signal. */
    whileStopping: stopSignals.during,
    attach: allSessions.attachAll,
    finishStartupRecovery(sessionId: SessionId) {
      gates.finishRecovery(sessionId)
      roster.get(sessionId)?.commands.notify()
    },
    retrySession: allSessions.retry,
    release: (beforeClose?: Parameters<typeof allSessions.release>[0]) => {
      exitRetries.cancelAll()
      return allSessions.release(async () => {
        try {
          await beforeClose?.()
        } finally {
          list.close()
        }
      })
    },
    batchResult: receipts.batchResult,
    batchTurn: receipts.batchTurn,
    wasNotSubmitted: receipts.wasNotSubmitted,
    readCommand: lookup.command,
    steerHandover: steers.handover,
    queueHeld(sessionId: SessionId): boolean {
      return gates.isHeld(sessionId)
    },
    savedPrompt(sessionId: SessionId, id: string) {
      return withReaderStore(sessionId, store => store.savedPrompt(id))
    },
    hasHeldDeferredCommands(sessionId: SessionId): boolean {
      const live = roster.get(sessionId)
      return files.withActive(sessionId, store =>
        store.hasHeldDeferredCommands(live?.requests)
      )
    },
    hasPendingDeferredCommands(sessionId: SessionId): boolean {
      return files.withActive(sessionId, store =>
        store.hasPendingDeferredCommands()
      )
    },
    holdQueue(sessionId: SessionId, reason?: 'stop'): void {
      gates.hold(sessionId, reason)
      recheckWaits(sessionId)
    },
    recheckWaits,
    async releaseQueue(sessionId: SessionId): Promise<Failure | undefined> {
      if (gates.isRecovering(sessionId)) {
        releaseHeldQueue(sessionId)
        return undefined
      }
      const available = await ensureAgent(sessionId, true)
      const refused = 'refused' in available ? available.refused : undefined
      if (refused !== undefined && refused.code !== ephemeralConversationLost)
        throw new Error(refused.message, { cause: refused })
      releaseHeldQueue(sessionId)
      return refused
    },
    releaseHeldQueue,
    versionsInUse: () =>
      versionsInUse({
        sessionsRoot,
        files,
        providers: options.providers,
        connect: processes.connect
      }),

    hasCompletedTurn: lookup.hasCompletedTurn,
    commandEvents: lookup.commandEvents,
    lastTurn: lookup.lastTurn,
    approvalEvents: lookup.approvalEvents,
    hasHistoryEvent: lookup.hasEvent,
    hasQuestion: lookup.hasQuestion,
    savedBindings: lookup.savedBindings,
    previousContext: lookup.usageContext,
    readHistory: history.read,
    readLiveHistory: history.readLive,
    readLiveHistoryNear: history.readLiveNear,
    historySnapshot: history.snapshot,
    historyEpoch: history.epoch,
    guardHistoryEpoch: history.guardEpoch,
    trackHistoryRead: (sessionId: string) => files.pinHistoryReader(sessionId),
    historySequenceHead: history.sequenceHead,
    forkHead: history.forkHead,
    activeFrom: history.activeFrom,
    forgetHistoryEpoch: history.forgetEpoch,
    clearHistoryEpochs: history.clearEpochs,
    historyPages: history.pages,
    unseededForkResume: (sessionId: SessionId) =>
      files.withIndex(
        sessionId,
        store => store.historyRange(0, 1, false)[0]?.resume
      ),
    boundedForkHistory: history.boundedForkHistory,
    fitsActiveDisplayRange: history.fitsActiveDisplayRange,
    messageTailPages(
      view: Parameters<typeof history.pages>[0],
      from: number,
      through: number,
      raw: boolean | 'slots' | 'prepare-slots' = false,
      options: {
        rowsPerPage?: number
        parts?: boolean
        maxRawBytes?: number
      } = {}
    ) {
      return history.pages(
        { ...view, through },
        {
          raw: raw === false ? 'display' : raw,
          ...options,
          ...(from === 0 ? {} : { after: { entry: from, eventIndex: null } })
        }
      )
    },
    messageTailSourcePath(sessionId: SessionId, source?: Incarnation) {
      return join(
        source === undefined
          ? files.root(sessionId)
          : files.incarnation(sessionId, source),
        'session.sqlite'
      )
    },
    extendHistorySnapshot: history.extendSnapshot,
    historyPagesTyped: history.typedPages,
    withRecent<T>(
      sessionId: SessionId,
      read: (store: DurableSessionStore<JsonValue>) => T
    ): T {
      return files.withIndex(sessionId, store => {
        try {
          return read(store)
        } catch (error) {
          throw store.indexFailure(error)
        }
      })
    },
    async withRecentReader<T>(
      sessionId: SessionId,
      read: (
        store: ReturnType<DurableSessionStore<JsonValue>['messageTailIndex']>
      ) => Promise<T>
    ): Promise<T> {
      const preparing = prepareBootId()
      if (preparing !== undefined) await preparing
      const root = files.open(sessionId)
      const reader = files.pinHistoryReader(sessionId, () => root.close())
      try {
        const result = await read(root.messageTailIndex())
        reader.assertOpen()
        return result
      } catch (error) {
        reader.assertOpen()
        throw root.indexFailure(error)
      } finally {
        reader.close()
      }
    },
    /**
     * Makes the derived file ready to use, or returns undefined when it is.
     * The caller keeps the session's folder in place until this settles.
     */
    prepareIndex(sessionId: SessionId): Promise<void> | undefined {
      const start = () =>
        prepareDerivedFile(files.root(sessionId), storeBusyTimeoutMs, message =>
          options.report?.({ message })
        )
      const boot = prepareBootId()
      return boot === undefined ? start() : boot.then(start)
    },
    /** The caller keeps the session's folder in place until this settles. */
    async saveIndexCopy(sessionId: SessionId): Promise<void> {
      const root = files.open(sessionId)
      try {
        await root.saveIndexCopy()
      } catch (error) {
        throw root.indexFailure(error)
      } finally {
        root.close()
      }
    },
    /** The derived turn index lives in the session's root store: it outlasts replacements. */
    readForkIndexRow: (sessionId: SessionId, id: number): unknown =>
      files.withIndex(sessionId, store => store.forkIndexRow(id)),
    saveForkIndexRows: (
      sessionId: SessionId,
      rows: readonly { id: number; value: unknown }[]
    ) => files.withIndex(sessionId, store => store.saveForkIndexRows(rows)),
    readTurnIndexRow: (
      sessionId: SessionId,
      id: number,
      maxBytes?: number
    ): unknown =>
      files.withIndex(sessionId, store => store.turnIndexRow(id, maxBytes)),
    saveTurnIndex: (
      sessionId: SessionId,
      rows: readonly { id: number; position: number; value: unknown }[],
      fresh: boolean
    ) => files.withIndex(sessionId, store => store.saveTurnIndex(rows, fresh)),
    readRestoreIdsProgress: (sessionId: SessionId) =>
      files.withIndex(sessionId, store => store.restoreIdsProgress()),
    stageRestoreIds: (
      sessionId: SessionId,
      epoch: string,
      ids: ReadonlyMap<string, number>,
      progress: unknown
    ) =>
      files.withIndex(sessionId, store =>
        store.stageRestoreIds(epoch, ids, progress)
      ),
    async hasRestorePrefixIds(
      sessionId: SessionId,
      epoch: string,
      through: number,
      ids: readonly string[],
      step: () => Promise<void>
    ): Promise<boolean> {
      const root = files.open(sessionId)
      const reader = files.pinHistoryReader(sessionId, () => root.close())
      try {
        for (let start = 0; start < ids.length; start += 256) {
          reader.assertOpen()
          if (
            root.hasRestorePrefixIds(
              epoch,
              through,
              ids.slice(start, start + 256)
            )
          )
            return true
          await step()
        }
        reader.assertOpen()
        return false
      } finally {
        reader.close()
      }
    },
    readReaderCache: (sessionId: SessionId) =>
      withReaderStore(sessionId, store => store.readerCache()),
    writeReaderCache: (
      sessionId: SessionId,
      value: ReaderCache,
      replaceInvalid = false,
      timing?: StoreSlice
    ) =>
      withReaderStore(sessionId, store =>
        store.saveReaderCache(value, replaceInvalid, timing)
      ),

    forkConversation: (input: Parameters<typeof forkConversation>[0]) =>
      forkConversation(input),
    async replaceConversation(
      input: Parameters<typeof replacement.replaceConversation>[0],
      diagnostic?: Parameters<typeof replacement.replaceConversation>[1]
    ) {
      await prepareHistory(input.sessionId)
      return replacement.replaceConversation(input, diagnostic)
    },
    getConversationReplacement: replacement.getConversationReplacement,
    abandonConversationReplacement: abandonment.abandonConversationReplacement,
    continueConversationReplacement:
      replacement.continueConversationReplacement,
    createSession,
    /** Whether the conversation can be forked without starting its agent. */
    async forksAsItIs(sessionId: SessionId): Promise<boolean> {
      await lifecycle.duringWork(async () => reattachDeferred(sessionId))
      return (
        roster.get(sessionId)?.ready === true ||
        providerFor(savedSnapshot(files, sessionId).definition.providerId)
          ?.agent.forkRunsIn === 'candidate'
      )
    },
    deleteScratch,
    deleteSession: deletion.deleteSession,
    stopAgent: deletion.stopAgent,
    restartAgent,

    appendHistory(input: {
      sessionId: SessionId
      operationId: string
      entries: readonly JsonValue[]
    }) {
      if (!lifecycle.ownsFolder())
        throw new HyperFailure(
          'hyper-unavailable',
          'Keeper host does not hold the session folder lock.',
          { sessionId: input.sessionId }
        )
      return history.append(input)
    },

    waitForHostTools: waits.waitForHostTools,

    hostToolsChangeMode(sessionId: SessionId) {
      const live = roster.get(sessionId)
      if (live === undefined || !live.ready || live.foldState === undefined)
        return 'restart' as const
      const agent = providerFor(live.store.definition.providerId)?.agent
      if (
        agent?.hostToolChanges === undefined ||
        agent.turnEnd.withHostTools === undefined
      )
        return 'restart' as const
      const body = live.store.state().settled.at(-1)?.body ?? null
      const takeoverVersion = live.store.definition.takeoverVersion
      return agent.hostToolChanges({
        body,
        state: live.foldState,
        ...(takeoverVersion === undefined ? {} : { takeoverVersion })
      })
    },

    /**
     * Asks the session's running agent for its commands and skills. Null
     * when the agent is not running or ends before it answers.
     */
    async askCommands(
      sessionId: SessionId,
      signal?: AbortSignal
    ): Promise<CommandsResult | null> {
      const attaching = reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      const live = roster.get(sessionId)
      if (live === undefined) return null
      const id = `commands/${randomUUID()}`
      const reply = Promise.withResolvers<CommandsResult>()
      const aborted = Promise.withResolvers<null>()
      const onAbort = (): void => aborted.resolve(null)
      signal?.addEventListener('abort', onAbort, { once: true })
      live.commandsReplies.set(id, reply.resolve)
      try {
        signal?.throwIfAborted()
        const written = await live.commands.send(
          id,
          { type: 'list-commands' },
          null
        )
        if (written.refused !== undefined) return { refused: written.refused }
        const answer = await Promise.race([
          reply.promise,
          aborted.promise,
          live.result.then(() => null)
        ])
        signal?.throwIfAborted()
        return answer
      } finally {
        live.commandsReplies.delete(id)
        signal?.removeEventListener('abort', onAbort)
      }
    },

    /**
     * Asks the session's running agent to read a resource from one of its
     * MCP servers. Null when the agent is not running or ends before it
     * answers.
     */
    readResource(
      sessionId: SessionId,
      command: Extract<Command, { type: 'read-resource' }>,
      signal?: AbortSignal
    ): Promise<ResourceResult | null> {
      return askMcp(
        sessionId,
        command,
        output =>
          output.type === 'resource-result' ? output.result : undefined,
        signal
      )
    },

    /**
     * Asks the session's running agent to call a tool on one of its MCP
     * servers, with no turn. Null when the agent is not running or ends
     * before it answers.
     */
    callTool(
      sessionId: SessionId,
      command: Extract<Command, { type: 'call-tool' }>,
      signal?: AbortSignal
    ): Promise<ToolCallAnswer | null> {
      return askMcp(
        sessionId,
        command,
        output =>
          output.type === 'tool-call-result' ? output.result : undefined,
        signal
      )
    },

    /**
     * Asks the session's running agent about the work it holds, or uses one
     * of its own controls for it. Null when the agent is not running or ends
     * before it answers. A read like `askCommands`: nothing is saved.
     */
    async askWork(
      sessionId: SessionId,
      request: WorkRequest,
      signal?: AbortSignal
    ): Promise<WorkResult | null> {
      const attaching = reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      const live = roster.get(sessionId)
      if (!live?.ready) return null
      const id = `work/${randomUUID()}`
      const reply = Promise.withResolvers<WorkResult>()
      const aborted = Promise.withResolvers<null>()
      const onAbort = (): void => aborted.resolve(null)
      signal?.addEventListener('abort', onAbort, { once: true })
      live.workReplies.set(id, reply.resolve)
      try {
        signal?.throwIfAborted()
        const written = await live.commands.send(
          id,
          { type: 'work', request },
          null
        )
        if (written.refused !== undefined) return { refused: written.refused }
        const answer = await Promise.race([
          reply.promise,
          aborted.promise,
          live.result.then(() => null)
        ])
        signal?.throwIfAborted()
        return answer
      } finally {
        live.workReplies.delete(id)
        signal?.removeEventListener('abort', onAbort)
      }
    },

    /**
     * The list the session's running agent last announced, for a provider
     * whose harness only announces it. Waits while a starting agent's
     * announcement is still to come. `unannounced`: the agent runs and no
     * announcement is known or coming. Null: the agent is not running or
     * ended without one.
     */
    async announcedCommands(
      sessionId: SessionId,
      signal?: AbortSignal
    ): Promise<CommandList | 'unannounced' | null> {
      const attaching = reattachDeferred(sessionId)
      if (attaching !== undefined) await attaching
      const live = roster.get(sessionId)
      const read = providerFor(live?.store.definition.providerId ?? '')?.agent
        .announcedCommands
      if (live === undefined || read === undefined) return null
      const aborted = Promise.withResolvers<'ended'>()
      const onAbort = (): void => aborted.resolve('ended')
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        for (;;) {
          signal?.throwIfAborted()
          const moved = Promise.withResolvers<'moved'>()
          const wake = (): void => moved.resolve('moved')
          live.stateWaiters.add(wake)
          try {
            const list =
              live.foldState === undefined ? 'pending' : read(live.foldState)
            if (list === null) return 'unannounced'
            if (list !== 'pending') return list
            const next = await Promise.race([
              moved.promise,
              aborted.promise,
              live.result.then(() => 'ended' as const)
            ])
            if (next === 'ended') {
              signal?.throwIfAborted()
              return null
            }
          } finally {
            live.stateWaiters.delete(wake)
          }
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },

    /** Requests the agent's fold has opened and not closed, known before any subscriber sees their entries. */
    knownRequests(sessionId: SessionId): ReadonlyMap<RequestId, OpenRequest> {
      return roster.get(sessionId)?.known ?? new Map()
    },

    /** Resolves once a request the pump knows is exposed or closed, or its agent ends; at once if it is not waiting. */
    requestExposed(sessionId: SessionId, request: RequestId): Promise<void> {
      const live = roster.get(sessionId)
      if (
        live === undefined ||
        !live.known.has(request) ||
        live.requests.has(request) ||
        live.controller.signal.aborted
      )
        return Promise.resolve()
      const { promise, resolve } = Promise.withResolvers<void>()
      const waiters = live.exposureWaiters.get(request) ?? new Set()
      live.exposureWaiters.set(request, waiters)
      waiters.add(resolve)
      live.controller.signal.addEventListener('abort', () => resolve(), {
        once: true
      })
      return promise
    },

    /**
     * Resolves once a request has closed everywhere (the pump no longer knows
     * it, and the manager was told if it was shown), or its agent ends; at
     * once if it is not open.
     */
    requestClosed(sessionId: SessionId, request: RequestId): Promise<void> {
      const live = roster.get(sessionId)
      if (
        live === undefined ||
        (!live.known.has(request) && !live.requests.has(request)) ||
        live.controller.signal.aborted
      )
        return Promise.resolve()
      const { promise, resolve } = Promise.withResolvers<void>()
      const waiters = live.closeWaiters.get(request) ?? new Set()
      live.closeWaiters.set(request, waiters)
      waiters.add(resolve)
      live.controller.signal.addEventListener('abort', () => resolve(), {
        once: true
      })
      return promise
    },

    startSessionList: list.start,
    seedSessionList: list.seed,
    listSessionIds: list.ids,
    listedSessionSnapshot(sessionId: SessionId) {
      const live = roster.get(sessionId)
      const saved = list.snapshot(
        sessionId,
        gates.isHeld(sessionId),
        live?.requests
      )
      return {
        ...saved,
        child:
          live?.store.definition.incarnation === saved.definition.incarnation
            ? (live.child ?? undefined)
            : undefined
      }
    },

    sessionViewSnapshot(sessionId: SessionId, timing?: SavedSnapshotTiming) {
      const live = roster.get(sessionId)
      const saved = savedViewSnapshot(
        files,
        sessionId,
        gates.isHeld(sessionId),
        live?.requests,
        timing
      )
      return {
        ...saved,
        child:
          live?.store.definition.incarnation === saved.definition.incarnation
            ? (live.child ?? undefined)
            : undefined
      }
    },

    sessionSnapshot(input: {
      sessionId: SessionId
      view?: boolean
      timing?: SavedSnapshotTiming
    }) {
      const saved = savedSnapshot(
        files,
        input.sessionId,
        input.view,
        input.timing
      )
      const live = roster.get(input.sessionId)
      return {
        ...saved,
        ...(live?.child != null &&
        live.store.definition.incarnation === saved.definition.incarnation
          ? { child: live.child }
          : {}),
        agentGone:
          live === undefined ||
          (!live.ready && !gates.isRecovering(input.sessionId)),
        idle:
          !gates.isChanging(input.sessionId) &&
          saved.activeTurnId === null &&
          !requestHoldsSession(live?.requests.values()),
        openRequests: live?.requests.size ?? 0
      }
    },

    answerReceipt: receipts.answerReceipt,

    /** `stopId`: the stop that cancels it, recorded for the provider. */
    cancelWaitingPrompt(sessionId: SessionId, stopId?: string): boolean {
      return roster.get(sessionId)?.commands.cancelAgentWait(stopId) === true
    },

    stopBarrier: waits.stopBarrier,

    hasPendingSteer(sessionId: SessionId): boolean {
      return roster.get(sessionId)?.steers.any() === true
    },

    hasPendingPrompt(sessionId: SessionId): boolean {
      return roster.get(sessionId)?.prompts.any() === true
    },

    promptDelivery: receipts.promptDelivery,

    questionConfirmsAnswers(sessionId: SessionId, request: RequestId): boolean {
      const question = roster.get(sessionId)?.requests.get(request)
      return question?.kind === 'question' && question.confirmsAnswers === true
    },

    waitForPendingPrompt: waits.waitForPendingPrompt,

    promptReceipt: receipts.promptReceipt,

    async send(input: Parameters<typeof sender.send>[0]) {
      const attaching = reattachDeferred(input.sessionId)
      if (attaching !== undefined) await attaching
      return sender.send(input)
    }
  }
  return host
}
