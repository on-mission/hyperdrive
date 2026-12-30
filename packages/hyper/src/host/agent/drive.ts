import type { JsonValue, SessionId } from '../../events/values.js'
import type { Diagnostic } from '../../manager/public.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import type { Failed } from '../failed.js'
import { type PumpEffects, pump } from '../pump.js'
import type { PendingHandoff } from '../session-store.js'
import { slowWork, storeWork } from '../store-work.js'
import type { LiveAgent } from './live.js'
import { startInput } from './start-input.js'

type PumpInput = Parameters<typeof pump>[0]

/** Connects one provider's agent to the pump, from its saved state on. */
export const drive = async (
  provider: Provider,
  {
    live,
    report,
    socketRoot,
    nodeBinary,
    epoch,
    effects,
    onCommitActivity,
    onReady,
    canDispatchTool,
    notifyStopWaiters,
    onHandoffDelivered,
    onExited
  }: {
    live: LiveAgent
    report: ((diagnostic: Diagnostic) => void) | undefined
    socketRoot: string
    nodeBinary: string
    epoch: number
    effects: PumpEffects<JsonValue>
    onCommitActivity?:
      | ((sessionId: SessionId) => (() => void) | Promise<() => void>)
      | undefined
    onReady: NonNullable<PumpInput['onReady']>
    canDispatchTool: () => boolean
    notifyStopWaiters: () => void
    onHandoffDelivered: (handoff: PendingHandoff) => void
    onExited: NonNullable<PumpInput['onExited']>
  }
): Promise<Failed | null> => {
  const { agent } = provider
  const { store, keeper } = live
  const start = startInput({ provider, store, socketRoot, nodeBinary })
  if ('failure' in start) return start
  // Reattaching within one host tenure still requires a new Keeper lease.
  const identity = await keeper.identify()
  const recoverPromptStarts = (state: unknown) => {
    for (const { commandId, turnId } of agent.recoveredPromptStarts?.(state) ??
      []) {
      if (
        !live.prompts.has(commandId) ||
        !store.recoverPromptStart(commandId, turnId)
      )
        continue
      live.prompts.settle(commandId)
      notifyStopWaiters()
    }
  }
  const result = await pump({
    keeper,
    epoch: Math.max(epoch, identity.maxEpochSeen + 1),
    store: store.pumpStore(),
    ledger: store.ledger,
    commands: live.commands,
    writeCommandBytes: (id, write) =>
      slowWork(report, 'keeper-write', store.definition.sessionId, write, id),
    queueHeld: live.queueHeld,
    promptBlocked: live.promptBlocked,
    deferredCommands: {
      next: (idle, seq, admit) =>
        store.nextDeferredCommand(epoch, idle, seq, admit),
      finish: (id, result, seq) => store.finishDeferredCommand(id, result, seq)
    },
    agent,
    images: provider.support.images,
    start,
    signal: live.controller.signal,
    saveOnAbort: true,
    lastKeeper: () => live.lastKeeper,
    onRecordSaved: () => {
      live.recordSaved = true
    },
    hasPendingHostOperations: () =>
      live.tools.any() || store.hasPendingDeferredCommands(),
    onReady,
    onReplayedPromptStart: (commandId, turnId, seq) => {
      if (
        live.prompts.has(commandId) &&
        store.recoverPromptStart(commandId, turnId, seq)
      ) {
        live.prompts.settle(commandId)
        notifyStopWaiters()
      }
    },
    onState: state => {
      live.foldState = state
      for (const wake of live.stateWaiters) wake()
      recoverPromptStarts(state)
    },
    onExited,
    canDispatchTool,
    hostOwnsMessages: true,
    handoff: () => store.state().pendingHandoff?.text,
    effects: {
      ...effects,
      async commit(batch, harnessAdvanced) {
        const { sessionId, incarnation } = store.definition
        const activity = onCommitActivity?.(sessionId)
        const finishActivity =
          typeof activity === 'function' || activity === undefined
            ? activity
            : await activity
        let timing: ReturnType<typeof storeWork> | undefined
        let pending: PendingHandoff | null | undefined
        try {
          pending = batch.display.some(
            ({ event }) => event.type === 'turn.completed'
          )
            ? store.state().pendingHandoff
            : undefined
          const unconfirmedSteers = live.steers.unconfirmedAt(
            batch.display.flatMap(({ event }) =>
              event.type === 'turn.completed' ? [event['turnId']] : []
            )
          )
          timing = storeWork(report, 'keeper-commit', sessionId, incarnation)
          await store.commit(
            { ...batch, unconfirmedSteers },
            agent.turnEnd.bodyVersion,
            agent.turnEnd.withHostTools,
            timing
          )
        } finally {
          finishActivity?.()
          timing?.finish()
        }
        if (pending != null && store.state().pendingHandoff === null)
          onHandoffDelivered(pending)
        await effects.commit(batch, harnessAdvanced)
        recoverPromptStarts(live.foldState)
        // A steer written just after its turn ended starts a turn of its own.
        for (const { commandId, turnId } of batch.starts ?? []) {
          if (commandId === undefined) continue
          // An unreadable saved command must not fail the committed batch.
          const entry = await store.ledger
            .getCommand(commandId)
            .catch(() => null)
          if (entry?.command.type !== 'steer') continue
          await effects.steerResult?.({
            type: 'steer-result',
            commandId,
            outcome: 'accepted'
          })
          await effects.steerResult?.({
            type: 'steer-delivered',
            commandId,
            turnId
          })
        }
      }
    }
  })
  return 'failed' in result
    ? { failure: result.failed, options: result.options }
    : null
}
