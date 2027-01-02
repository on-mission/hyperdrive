import type { GoalResult } from '../../events/schema.js'
import type { Failure, JsonValue, SessionId } from '../../events/values.js'
import { operationFailure } from '../../failure.js'
import type { KeeperClient } from '../../keeper/client.js'
import type {
  Incarnation,
  RecordEntry,
  RequestId,
  Seq
} from '../../keeper/record.js'
import type { Diagnostic } from '../../manager/public.js'
import type { KeeperIdentity } from '../../platform/keeper-process.js'
import type {
  CommandsResult,
  ForkResult,
  ForkSupport,
  HostToolResult,
  HostToolsResult,
  OpenRequest,
  AnyProvider as Provider,
  SettingsResult,
  WorkResult
} from '../../providers/contract.js'
import type { ExitRetries } from '../change/exit-retries.js'
import { CommandInbox } from '../commands.js'
import { type Failed, failure } from '../failed.js'
import {
  handoffDelivered,
  loadLegacyHandoff
} from '../files/pending-handoff.js'
import type { SessionFiles } from '../files/session-files.js'
import type { Gates } from '../gates.js'
import type { Lifecycle } from '../lifecycle.js'
import type { McpOutput, PumpEffects } from '../pump.js'
import type { Roster, Slot } from '../roster.js'
import {
  DurableSessionStore,
  type HistoryBatch,
  type HistorySummary
} from '../session-store.js'
import { createAppTools } from './app-tools.js'

/** A provider's answer to a goal command: the result, or the harness's refusal. */
export type GoalReply = GoalResult | { readonly refused: Failure }

/**
 * Callers waiting for a goal command's answer, by `goalReplyKey`. Shared by
 * the host's agents: an agent started with a goal call answers it before
 * the call has an agent to wait on.
 */
export type GoalReplies = Map<string, (result: GoalReply) => void>

export const goalReplyKey = (sessionId: string, commandId: string): string =>
  `${sessionId}/${commandId}`

import { drive } from './drive.js'
import { createEffects } from './effects.js'
import { noteProgress } from './ended-or-wait.js'
import { createOpenPrompts } from './open-prompts.js'
import { createOpenSteers } from './open-steers.js'
import type { KeeperProcesses } from './process.js'
import { forkSupportFor } from './start-input.js'

type Tool = Extract<OpenRequest, { kind: 'tool-call' }>
type Exit = Extract<RecordEntry, { kind: 'exit' }>
export type HostHooks = {
  onAgentGone?(
    sessionId: SessionId,
    turnId: string | null,
    failure: Failure | undefined,
    summary: HistorySummary,
    incarnation: Incarnation
  ): Promise<void>
  onStoppedSession?(sessionId: SessionId, summary: HistorySummary): void
  onExited?(sessionId: SessionId, exit: Exit): void
  /** A steer outcome or agent exit may settle a queued handover. */
  onSteer?(sessionId: SessionId): void
  onLive?(sessionId: SessionId, foldedDurableSeq: Seq | null): void
  onCommitActivity?(sessionId: SessionId): () => void
  onCommit?(
    sessionId: SessionId,
    batch: HistoryBatch<JsonValue>,
    harnessAdvanced?: boolean
  ): void
  onRequest?(
    sessionId: SessionId,
    id: RequestId,
    what: OpenRequest,
    approval?: { approvalId: RequestId; at: number }
  ): void
  onAnswerFailure?(
    sessionId: SessionId,
    commandId: string,
    failure: Failure
  ): void
  onRequestClosed?(
    sessionId: SessionId,
    id: RequestId,
    how: Parameters<PumpEffects<JsonValue>['closeRequest']>[1]
  ): void
  onFailure?(
    sessionId: SessionId,
    failure: Failure,
    context: {
      provider?: string
      error?: unknown
      /** What the consumer may do about it. */
      options: readonly 'restart-agent'[]
    }
  ): void
  report?(diagnostic: Diagnostic): void
  runTool?(
    sessionId: SessionId,
    id: RequestId,
    what: Tool,
    signal: AbortSignal
  ): Promise<HostToolResult>
}

export type LiveAgent = {
  readonly store: DurableSessionStore<JsonValue>
  readonly keeper: KeeperClient
  readonly dispose: () => void
  readonly commands: CommandInbox
  readonly queueHeld: () => boolean
  readonly promptBlocked: () => 'held' | 'hidden' | null
  /** Lets go of the Keeper at once. The next attachment replays the rest. */
  readonly controller: AbortController
  /**
   * Set before an abort by whoever ends this agent for good: no later
   * attachment will replay, so the pump saves the rest of Keeper's record
   * over this fresh connection. Null when the Keeper is gone.
   */
  lastKeeper?: Promise<KeeperClient | null>
  /** The pump saved all of it. Otherwise `saveRest` still has to. */
  recordSaved?: true
  /** It exited, and Keeper still holds rows that are not saved. */
  recordUnread?: true
  /** The pump ended because it could no longer reach its Keeper. */
  keeperLost?: true
  /** The record is saved, but the Keeper could not be stopped. */
  stopFailed?: true
  readonly tools: ReturnType<typeof createAppTools>
  readonly requests: Map<RequestId, OpenRequest>
  /** Requests the fold has opened and not closed, before the pump exposes them. */
  readonly known: Map<RequestId, OpenRequest>
  /** Callers waiting for a known request to be exposed or closed. */
  readonly exposureWaiters: Map<RequestId, Set<() => void>>
  /** Callers waiting for a known request to close. */
  readonly closeWaiters: Map<RequestId, Set<() => void>>
  readonly forkSupport: ForkSupport | undefined
  readonly prompts: ReturnType<typeof createOpenPrompts>
  readonly steers: ReturnType<typeof createOpenSteers>
  readonly stopWaiters: Set<() => void>
  /** Counts what `stopWaiters` were woken for, so no wake is missed. */
  progress: number
  readonly settingsReplies: Map<string, (result: SettingsResult) => void>
  readonly hostToolsReplies: Map<string, (result: HostToolsResult) => void>
  readonly hostToolsWaiters: Set<() => void>
  readonly forkReplies: Map<string, (result: ForkResult) => void>
  readonly commandsReplies: Map<string, (result: CommandsResult) => void>
  readonly goalReplies: GoalReplies
  readonly mcpReplies: Map<string, (output: McpOutput) => void>
  readonly workReplies: Map<string, (result: WorkResult) => void>
  /** Callers waiting for the fold state to move on. */
  readonly stateWaiters: Set<() => void>
  foldState?: unknown
  visible: boolean
  ready: boolean
  child: KeeperIdentity['child']
  failure?: Failure
  result: Promise<Failed | null>
}

/** Runs one agent until it ends. */
export const createAgentRunner = ({
  hooks,
  files,
  roster,
  gates,
  lifecycle,
  processes,
  socketRoot,
  nodeBinary,
  goalReplies,
  exitRetries
}: {
  hooks: HostHooks
  files: SessionFiles
  roster: Roster<LiveAgent>
  gates: Gates
  lifecycle: Lifecycle
  processes: KeeperProcesses
  socketRoot: string
  nodeBinary: string
  goalReplies: GoalReplies
  exitRetries: Pick<ExitRetries, 'isNews' | 'keeperLost' | 'stopFailed'>
}) => {
  const openOptions = hooks.report === undefined ? undefined : { measure: true }
  const createLive = ({
    store,
    keeper,
    provider,
    visible,
    dispose,
    prompts
  }: {
    store: DurableSessionStore<JsonValue>
    keeper: KeeperClient
    provider: Provider
    visible: boolean
    dispose: () => void
    prompts: Parameters<typeof createOpenPrompts>[0]
  }): LiveAgent => {
    const { sessionId } = store.definition
    const scratchSource = store.scratchSource()
    const live: LiveAgent = {
      store,
      keeper,
      dispose,
      commands: new CommandInbox(),
      queueHeld: () =>
        !live.visible ||
        gates.isHeld(sessionId) ||
        gates.isRecovering(sessionId),
      promptBlocked: () =>
        !live.visible ? 'hidden' : gates.isStopped(sessionId) ? 'held' : null,
      controller: new AbortController(),
      tools: createAppTools({
        // A call only gets here when the app gave a runTool.
        // The app knows a scratch session only as the one it works for.
        run: (id, call, signal) =>
          scratchSource === undefined
            ? hooks.runTool!(sessionId, id, call, signal)
            : hooks.runTool!(
                scratchSource,
                id,
                {
                  ...call,
                  origin: { ...call.origin, turnId: null, owningTurnId: null }
                },
                signal
              ),
        declaredTool: name =>
          store.definition.declaredTools.tools.find(tool => tool.name === name),
        finish: (id, result) => store.ledger.finishTool(id, result),
        reply: (id, result) =>
          live.commands.send(id, { type: 'tool-result', request: id, result }),
        failed: error =>
          hooks.onFailure?.(
            sessionId,
            failure('tool-reply-failed', String(error)).failure,
            { provider: provider.id, error, options: ['restart-agent'] }
          )
      }),
      requests: new Map(),
      known: new Map(),
      exposureWaiters: new Map(),
      closeWaiters: new Map(),
      forkSupport: forkSupportFor(provider),
      prompts: createOpenPrompts(prompts),
      steers: createOpenSteers({
        hasCompletedTurn: (id, before) => store.hasCompletedTurn(id, before),
        mayStaySilent: provider.agent.steerMayStaySilent === true
      }),
      stopWaiters: new Set(),
      settingsReplies: new Map(),
      hostToolsReplies: new Map(),
      hostToolsWaiters: new Set(),
      forkReplies: new Map(),
      commandsReplies: new Map(),
      goalReplies,
      mcpReplies: new Map(),
      workReplies: new Map(),
      stateWaiters: new Set(),
      progress: 0,
      visible,
      child: null,
      ready: false,
      result: Promise.resolve(null)
    }
    return live
  }

  const start = async (
    store: DurableSessionStore<JsonValue>,
    keeper: KeeperClient,
    provider: Provider,
    cleanup: {
      closeKeeper: (reason?: unknown) => void
      dispose: () => void
      registered: () => void
    },
    publish: boolean,
    attachSignal: AbortSignal = lifecycle.signal(),
    onAcquired?: () => void
  ): Promise<Failed | null> => {
    const { sessionId } = store.definition
    if (lifecycle.phase() === 'releasing')
      return failure('host-releasing', 'The Keeper host is releasing.', {
        sessionId
      })
    if (publish) loadLegacyHandoff(files, store)
    const outstanding = store.submittedPromptsAwaitingStart()
    const live = createLive({
      store,
      keeper,
      provider,
      visible: publish,
      dispose: cleanup.dispose,
      prompts: outstanding.pending
    })
    const notifyStopWaiters = () => noteProgress(live)
    for (const id of outstanding.unreadable) {
      hooks.report?.({
        message: `${sessionId}: The saved prompt ${id} could not be read or its delivery is unknown.`,
        sessionId,
        provider: provider.id
      })
    }
    const ready = Promise.withResolvers<'ready'>()
    let exitFailure: Failure | undefined
    let pumpError: { error: unknown } | undefined
    // Control EOF releases the lease and interrupts any in-flight reply.
    // The pump still saves its folded input before teardown closes the store.
    const abortKeeper = () => cleanup.closeKeeper(live.controller.signal.reason)
    live.controller.signal.addEventListener('abort', abortKeeper, {
      once: true
    })
    const stopEnded = async () => {
      const failed = await processes.stopEnded(
        store.directory,
        live.controller.signal,
        lifecycle.attachSignal()
      )
      if (failed !== null) live.stopFailed = true
    }
    live.result = drive(provider, {
      socketRoot,
      nodeBinary,
      live,
      report: hooks.report,
      epoch: lifecycle.epoch(),
      onCommitActivity: hooks.onCommitActivity,
      recoverPromptReceiptsOnly: onAcquired !== undefined,
      onAcquired: child => {
        if (onAcquired === undefined) return
        live.child = child
        onAcquired()
      },
      onReady: (foldedDurableSeq, child) => {
        live.child = child
        live.ready = true
        if (publish) hooks.onLive?.(sessionId, foldedDurableSeq)
        ready.resolve('ready')
      },
      async onExited(exit, _lease, evidence) {
        if (!evidence.stopped) {
          const { code: status, signal } = exit
          const { stderr } = evidence
          const description = `The agent exited (code ${status ?? 'none'}, signal ${signal ?? 'none'}).`
          exitFailure = {
            code: 'keeper-exited',
            kind: 'provider-unavailable',
            message:
              stderr.length === 0 ? description : `${description}\n${stderr}`,
            provider: provider.id,
            sessionId,
            raw: { status, signal, stderr }
          }
        }
        live.child = null
        live.ready = false
        // The pump has persisted the final record. Keep the stop flag so a
        // later host can finish this cleanup if we die before the stop.
        if (live.visible) await gone(store, exitFailure)
        else store.markExited()
        await stopEnded()
        try {
          hooks.onExited?.(sessionId, exit)
        } catch {
          // An observer cannot change the pump result.
        }
        return exitFailure
      },
      onHandoffDelivered: handoff =>
        handoffDelivered(files, sessionId, handoff),
      canDispatchTool: () =>
        lifecycle.phase() !== 'releasing' && !gates.isChanging(sessionId),
      notifyStopWaiters,
      effects: createEffects({ live, hooks, notifyStopWaiters })
    })
      .catch(error => {
        if (
          live.controller.signal.aborted &&
          error === live.controller.signal.reason
        )
          return null
        pumpError = { error }
        return failure('pump-failed', String(error))
      })
      .then(async result => {
        try {
          if (publish && result?.failure.code === 'watch-closed') {
            const identity = await keeper.identify().catch(() => null)
            if (identity !== null && identity.child === null) {
              // With rows still unsaved, Keeper stays until they are read.
              if ((identity.durableSeq ?? -1) > (store.state().savedSeq ?? -1))
                live.recordUnread = true
              else {
                await gone(store)
                await stopEnded()
                result = null
                delete live.recordUnread
              }
            }
          }
          live.ready = false
          live.child = null
          // Requests the pump knew but never opened can no longer open.
          live.known.clear()
          for (const waiters of live.exposureWaiters.values())
            for (const release of waiters) release()
          live.exposureWaiters.clear()
          for (const waiters of live.closeWaiters.values())
            for (const release of waiters) release()
          live.closeWaiters.clear()
          live.steers.clear()
          notifyStopWaiters()
          live.commands.close()
          live.prompts.settleAll()
          notifyStopWaiters()
          if (result !== null) {
            live.failure = result.failure
            try {
              if (live.visible && exitRetries.isNews(sessionId, result.failure))
                hooks.onFailure?.(sessionId, result.failure, {
                  provider: provider.id,
                  options: result.options,
                  ...pumpError
                })
            } catch {
              /* Observer only. */
            }
          }
          // After an abort, whoever asked for it deals with the Keeper.
          if (publish && !live.controller.signal.aborted) {
            if (live.stopFailed)
              exitRetries.stopFailed(sessionId, store.directory)
            else if (result !== null && live.keeperLost)
              exitRetries.keeperLost(
                sessionId,
                result.failure,
                live.recordUnread === true
              )
          }
          return (
            result ??
            (exitFailure === undefined
              ? null
              : { failure: exitFailure, options: ['restart-agent'] as const })
          )
        } finally {
          live.controller.signal.removeEventListener('abort', abortKeeper)
        }
      })
    const slot: Slot = publish ? 'active' : 'candidate'
    roster.set(sessionId, live, slot)
    cleanup.registered()
    const signal = attachSignal ?? lifecycle.attachSignal()
    const cancel = () => {
      if (live.ready) return
      live.controller.abort()
      cleanup.closeKeeper()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    let result: Failed | null
    let keepLive = false
    try {
      if (signal?.aborted) cancel()
      const first = await Promise.race([ready.promise, live.result])
      if (first === 'ready' && roster.get(sessionId, slot) === live) {
        keepLive = true
        return null
      }
      result =
        first === 'ready'
          ? failure('keeper-exited', 'The agent was stopped during startup.', {
              kind: 'provider-unavailable',
              provider: provider.id,
              sessionId
            })
          : first
    } finally {
      signal?.removeEventListener('abort', cancel)
      // Once teardown removes this agent, it owns disposal after the pump.
      if (!keepLive && roster.get(sessionId, slot) === live) {
        roster.remove(sessionId, slot)
        cleanup.dispose()
      }
    }
    return (
      result ??
      failure(
        'keeper-exited',
        'The agent exited before the session reached live.',
        { kind: 'provider-unavailable', provider: provider.id, sessionId }
      )
    )
  }

  // From invocation onward, the runner owns both handles, even before roster
  // registration. A startup abort can close the client to unblock the pump.
  const run = async (
    store: DurableSessionStore<JsonValue>,
    keeper: KeeperClient,
    provider: Provider,
    publish = true,
    attachSignal?: AbortSignal,
    onAcquired?: () => void
  ): Promise<Failed | null> => {
    let keeperClosed = false
    const closeKeeper = (reason?: unknown) => {
      if (keeperClosed) return
      keeperClosed = true
      keeper.close(reason)
    }
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      try {
        closeKeeper()
      } finally {
        store.close()
      }
    }
    let registered = false
    try {
      return await start(
        store,
        keeper,
        provider,
        {
          closeKeeper,
          dispose,
          registered: () => {
            registered = true
          }
        },
        publish,
        attachSignal,
        onAcquired
      )
    } finally {
      if (!registered) dispose()
    }
  }

  const gone = async (
    store: DurableSessionStore<JsonValue>,
    failure?: Failure
  ) => {
    const { sessionId, incarnation } = store.definition
    const { activeTurnId, stopped } = store.state()
    await hooks.onAgentGone?.(
      sessionId,
      activeTurnId,
      failure,
      store.historySummary(),
      incarnation
    )
    if (!stopped || activeTurnId !== null) store.markExited()
    hooks.onSteer?.(sessionId)
  }

  /**
   * Saves what Keeper recorded and its store does not have yet, for an agent
   * that is about to be ended and has no pump that did. The fold's state went
   * with the pump, so it starts from the last settled turn, as an attachment
   * does. With nothing left to save it reads no record at all. Throws when the
   * connection fails: the rows are still there for a later try. Any other
   * failure would only repeat, and the agent must still end, so it is reported.
   */
  const saveRest = async ({
    sessionId,
    directory,
    keeper,
    provider,
    visible
  }: {
    sessionId: SessionId
    directory: string
    keeper: KeeperClient
    provider: Provider
    visible: () => boolean
  }): Promise<void> => {
    // The lease first: a write from an older connection is either in the
    // record by now or refused, so nothing can land behind the sample.
    const { maxEpochSeen, protocolVersion } = await keeper.identify()
    await keeper.acquire(maxEpochSeen + 1, protocolVersion)
    const { durableSeq } = await keeper.identify()
    const save = async (): Promise<Failed | null> => {
      let store = DurableSessionStore.open<JsonValue>(directory, openOptions)
      try {
        store.finishHandoffDelivery(handoff =>
          handoffDelivered(files, sessionId, handoff)
        )
        const { savedSeq } = store.state()
        if (durableSeq === null || durableSeq <= (savedSeq ?? -1)) return null
        if (store.pendingHistoryRepairs().includes('grok-finished-tools')) {
          store.close()
          await files.prepareHistory(sessionId, lifecycle.hostSignal())
          store = DurableSessionStore.open<JsonValue>(directory, openOptions)
        }
        const live = createLive({
          store,
          keeper,
          provider,
          visible: visible(),
          dispose() {},
          prompts: store.submittedPromptsAwaitingStart().pending
        })
        const notifyStopWaiters = () => noteProgress(live)
        // Aborted from the start: the pump folds and saves, and never acts.
        live.lastKeeper = Promise.resolve(keeper)
        live.controller.abort()
        return await drive(provider, {
          socketRoot,
          nodeBinary,
          live,
          report: hooks.report,
          epoch: lifecycle.epoch(),
          onCommitActivity: hooks.onCommitActivity,
          onReady() {},
          onExited: () => undefined,
          onHandoffDelivered: handoff =>
            handoffDelivered(files, sessionId, handoff),
          canDispatchTool: () => false,
          notifyStopWaiters,
          effects: createEffects({ live, hooks, notifyStopWaiters })
        })
      } finally {
        store.close()
      }
    }
    const result = await save().catch(error =>
      failure('pump-failed', String(error))
    )
    if (result === null) return
    if (result.failure.code === 'watch-closed')
      throw operationFailure(result.failure, { sessionId })
    hooks.report?.({
      message: `${sessionId}: The agent is ended without the last of its record: ${result.failure.message}`,
      sessionId,
      provider: provider.id
    })
  }

  return { run, gone, saveRest }
}

export type AgentRunner = ReturnType<typeof createAgentRunner>
