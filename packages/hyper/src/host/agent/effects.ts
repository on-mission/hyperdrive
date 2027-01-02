import { isDeepStrictEqual } from 'node:util'
import type { JsonValue } from '../../events/values.js'
import type { RequestId } from '../../keeper/record.js'
import { failure } from '../failed.js'
import type { PumpEffects } from '../pump.js'
import type { HistoryBatch } from '../session-store.js'
import { goalReplyKey, type HostHooks, type LiveAgent } from './live.js'

/** What one agent's record and app do when the pump reports something. */
export const createEffects = ({
  live,
  hooks,
  notifyStopWaiters
}: {
  live: LiveAgent
  hooks: HostHooks
  notifyStopWaiters: () => void
}): PumpEffects<JsonValue> => {
  const store = live.store
  const { sessionId } = store.definition
  const settlePromptStart = (id: string): void => {
    live.prompts.settle(id)
    notifyStopWaiters()
  }
  const publish = (
    batch: HistoryBatch<JsonValue>,
    harnessAdvanced?: boolean
  ) => {
    if (!live.visible) return
    try {
      hooks.onCommit?.(sessionId, batch, harnessAdvanced)
    } catch {
      /* Observer only. */
    }
  }
  /** Releases callers waiting for a request to close, once nothing holds it open. */
  const releaseCloseWaiters = (id: RequestId): void => {
    if (live.known.has(id) || live.requests.has(id)) return
    const waiters = live.closeWaiters.get(id)
    live.closeWaiters.delete(id)
    for (const release of waiters ?? []) release()
  }
  const releaseExposureWaiters = (id: RequestId): void => {
    const waiters = live.exposureWaiters.get(id)
    live.exposureWaiters.delete(id)
    for (const release of waiters ?? []) release()
  }
  return {
    notifySaved(batch) {
      // A batch carries no settlement, so subscribers only learn the history changed.
      publish(
        {
          ...batch,
          ends: [],
          resume: undefined
        },
        false
      )
    },
    replayedTurnCompleted(turnId) {
      if (typeof turnId !== 'string' || !store.hasCompletedTurn(turnId)) return
      live.steers.turnCompleted(turnId)
      notifyStopWaiters()
    },
    async commit(batch, harnessAdvanced) {
      for (const { event } of batch.display) {
        if (event.type === 'turn.completed') {
          live.steers.turnCompleted(event['turnId'])
        }
      }
      notifyStopWaiters()
      const starts = batch.starts ?? []
      for (const id of batch.promptsNotStarted ?? []) settlePromptStart(id)
      if (
        batch.resumeStatus === 'missing' ||
        batch.resumeStatus === 'unknown'
      ) {
        live.prompts.settleAll()
        notifyStopWaiters()
      }
      for (const { commandId } of starts) {
        if (commandId !== undefined) settlePromptStart(commandId)
      }
      publish(batch, harnessAdvanced)
    },
    openRequest(id, what, approval) {
      live.requests.set(id, what)
      // A send that fails on an open request waits here for one.
      notifyStopWaiters()
      if (
        what.kind !== 'tool-call' ||
        (what.available !== false && hooks.runTool === undefined)
      ) {
        hooks.onRequest?.(sessionId, id, what, approval)
        releaseExposureWaiters(id)
        return
      }
      live.tools.open(id, what)
    },
    recoverTool(id, entry) {
      live.requests.set(id, entry.what)
      if (entry.state !== 'finished' && entry.state !== 'unknown') return
      void live.commands
        .send(id, {
          type: 'tool-result',
          request: id,
          result: entry.result ?? {
            text:
              entry.what.kind === 'tool-call' && entry.what.available === false
                ? `No such tool: ${entry.what.tool}`
                : 'No answer came from the consumer tool.',
            failed: true
          }
        })
        .catch(() => undefined)
    },
    promptSubmitted(id) {
      live.prompts.submitted(id)
    },
    steerSubmitted(id, turnId) {
      live.steers.submitted(id, turnId)
    },
    steerObserved(id) {
      const turnId = store.acceptedSteerTurn(id)
      if (turnId !== undefined) live.steers.submitted(id, turnId)
    },
    unreadableCommand(id, error) {
      hooks.report?.({
        message: `${sessionId}: The saved command ${id} could not be read: ${String(error)}`,
        sessionId,
        provider: store.definition.providerId,
        error
      })
    },
    stopIntent(id, replaySeq) {
      for (const steer of live.steers.stopIntent(id, replaySeq)) {
        const batch = store.unconfirmedSteer(steer)
        if (batch !== undefined) publish(batch)
      }
      notifyStopWaiters()
    },
    commandUpdated(commandId, result) {
      notifyStopWaiters()
      if (
        result.delivery === 'not-written' ||
        result.delivery === 'unknown' ||
        result.delivery === 'partial' ||
        result.refused !== undefined
      ) {
        live.steers.decided(commandId)
        notifyStopWaiters()
      }
      if (
        (result.delivery === 'unknown' || result.delivery === 'partial') &&
        live.prompts.has(commandId)
      ) {
        settlePromptStart(commandId)
        hooks.report?.({
          message: `${sessionId}: The prompt ${commandId} has an unknown delivery outcome.`,
          sessionId,
          provider: store.definition.providerId
        })
      } else if (
        result.delivery === 'not-written' ||
        result.refused !== undefined
      )
        settlePromptStart(commandId)
      if (result.disposition === 'rejected' && result.refused !== undefined)
        hooks.onAnswerFailure?.(sessionId, commandId, result.refused)
    },
    requestKnown(id, what) {
      if (what !== undefined) {
        live.known.set(id, what)
        return
      }
      live.known.delete(id)
      releaseExposureWaiters(id)
      releaseCloseWaiters(id)
    },
    closeRequest(id, how) {
      live.requests.delete(id)
      notifyStopWaiters()
      live.tools.cancel(id)
      hooks.onRequestClosed?.(sessionId, id, how)
      releaseCloseWaiters(id)
    },
    userMessage(id) {
      const batch = store.userMessage(id)
      if (batch !== undefined) publish(batch)
    },
    async steerResult(result) {
      if (result.type === 'steer-queued') {
        live.steers.queued(result)
        notifyStopWaiters()
        return
      }
      if (result.type === 'steer-cancelled') {
        live.steers.decided(result.commandId)
        notifyStopWaiters()
        return
      }
      if (result.type === 'steer-unknown') {
        live.steers.decided(result.commandId)
        const command = await store.ledger.getCommand(result.commandId)
        const changed =
          command !== null &&
          command.result?.steer === undefined &&
          (command.result?.delivery !== 'unknown' ||
            !isDeepStrictEqual(command.result.refused, result.failure))
        if (changed)
          await store.ledger.recordCommandResult(result.commandId, {
            delivery: 'unknown',
            refused: result.failure
          })
        notifyStopWaiters()
        if (changed && live.visible) hooks.onSteer?.(sessionId)
        return
      }
      if (result.type === 'steer-result') {
        if (result.outcome === 'missed') live.steers.decided(result.commandId)
        else if (result.outcome === 'accepted') {
          live.steers.accepted(result.commandId)
        }
        const recorded = store.recordSteer(result.commandId, result.outcome)
        notifyStopWaiters()
        if (recorded && live.visible) hooks.onSteer?.(sessionId)
        return
      }
      live.steers.delivered(result.commandId, result.turnId)
      const batch = store.deliverSteer(
        result.commandId,
        result.images,
        result.turnId
      )
      notifyStopWaiters()
      if (batch !== undefined) publish(batch)
    },
    settingsResult({ commandId, result }) {
      if (commandId !== undefined) live.settingsReplies.get(commandId)?.(result)
    },
    hostToolsResult({ commandId, result }) {
      live.hostToolsReplies.get(commandId)?.(result)
      for (const wake of live.hostToolsWaiters) wake()
    },
    forkResult(id, result) {
      const pending = store.fork(id)
      if (pending === undefined || !('unknown' in pending.result)) return
      const validated =
        'resume' in result &&
        (result.resume.vendorSessionId.length === 0 ||
          result.resume.vendorSessionId ===
            store.state().resume?.vendorSessionId)
          ? {
              refused: failure(
                'fork-invalid-handle',
                'The provider returned an invalid fork.'
              ).failure
            }
          : result
      store.saveFork(id, pending.input, validated)
      live.forkReplies.get(id)?.(validated)
    },
    commandsResult(id, result) {
      live.commandsReplies.get(id)?.(result)
    },
    goalResult(id, result) {
      live.goalReplies.get(goalReplyKey(sessionId, id))?.(result)
    },
    mcpResult(output) {
      live.mcpReplies.get(output.commandId)?.(output)
    },
    workResult(id, result) {
      live.workReplies.get(id)?.(result)
    },
    unknownWrite() {}
  }
}
