import type { JsonValue, SessionId } from '../../events/values.js'
import { type Failed, failure } from '../failed.js'
import { recordHandoffDelivery } from '../files/pending-handoff.js'
import { DurableSessionStore, type RestartPlan } from '../session-store.js'
import {
  type CatchUpScope,
  describeCatchUp,
  timeStartup,
  withCatchUpScope
} from '../startup-phases.js'
import { storeOpenFailure } from '../store-migrations/stores.js'
import { slowWork } from '../store-work.js'
import type { AbandonReplacement } from './abandon-replacement.js'
import type { ChangeContext } from './context.js'
import type { ExitRetries } from './exit-retries.js'
import type { TakeAway } from './take-away.js'

export type AttachFailure = Failed & { error?: unknown; provider?: string }

export type AttachOne =
  | { state: 'attached' | 'skipped' }
  | { state: 'failed'; detail: AttachFailure }
  | { state: 'restarting'; step: RestartPlan['step'] }
  /** A temporary session an earlier manager did not get to delete. */
  | { state: 'scratch'; operationId: string }
/** Attach to the Keeper and agent for one session. */
export const createAttach = (
  context: Pick<
    ChangeContext,
    | 'files'
    | 'hooks'
    | 'lifecycle'
    | 'processes'
    | 'providerFor'
    | 'roster'
    | 'runner'
  >,
  takeAway: TakeAway,
  abandonment: AbandonReplacement,
  exitRetries: Pick<ExitRetries, 'saved'>
) => {
  const { files, lifecycle, roster, providerFor, processes, runner, hooks } =
    context
  const openOptions = hooks.report === undefined ? undefined : { measure: true }
  const { run, gone: agentGone } = runner
  const { abandonReplacement } = abandonment
  const deferred = new Set<SessionId>()
  const attaching = new Map<SessionId, Promise<AttachOne>>()
  const open = async (
    directory: string,
    store: DurableSessionStore<JsonValue>,
    signal?: AbortSignal,
    onAcquired?: () => void
  ): Promise<AttachFailure | null> => {
    let handedOff = false
    let providerId: string | undefined
    try {
      const { definition } = store
      providerId = definition.providerId
      const provider = providerFor(definition.providerId)
      if (provider === undefined)
        return {
          ...failure(
            'provider-not-registered',
            'No provider is registered with that id.',
            {
              kind: 'invalid-request',
              provider: definition.providerId,
              sessionId: definition.sessionId
            }
          ),
          provider: definition.providerId
        }
      const keeper = await slowWork(
        hooks.report,
        'connect',
        definition.sessionId,
        () => processes.connect(directory, signal)
      )
      if (keeper === null) {
        await agentGone(store)
        return failure(
          'keeper-exited',
          'The session Keeper is no longer running.'
        )
      }
      handedOff = true
      // Measured only for a reported run, and kept by that run alone.
      const catchUp: CatchUpScope | undefined =
        hooks.report === undefined ? undefined : {}
      const result = await slowWork(
        hooks.report,
        'run-ready',
        definition.sessionId,
        () =>
          withCatchUpScope(catchUp, () =>
            run(store, keeper, provider, true, signal, onAcquired)
          ),
        undefined,
        catchUp === undefined
          ? undefined
          : (began, ended) => describeCatchUp(catchUp, began, ended)
      )
      return result === null ? null : { ...result, provider: provider.id }
    } catch (error) {
      return {
        ...failure('keeper-unavailable', String(error)),
        error,
        ...(providerId === undefined ? {} : { provider: providerId })
      }
    } finally {
      if (!handedOff) store.close()
    }
  }

  const attachOne = (
    sessionId: SessionId,
    signal?: AbortSignal,
    onAcquired?: () => void
  ): Promise<AttachOne> => {
    const pending = attaching.get(sessionId)
    if (pending !== undefined) return pending
    const wasDeferred = deferred.has(sessionId)
    const attempt = (async (): Promise<AttachOne> => {
      const prior = roster.get(sessionId)
      if (prior?.ready) return { state: 'attached' }
      if (prior !== undefined) {
        try {
          await prior.result
        } finally {
          if (roster.get(sessionId) === prior) roster.remove(sessionId)
          prior.dispose()
        }
      }
      signal?.throwIfAborted()
      const directory = files.root(sessionId)
      let root: DurableSessionStore<JsonValue> | undefined
      let store: DurableSessionStore<JsonValue> | undefined
      let active: string
      let state: ReturnType<DurableSessionStore<JsonValue>['state']>
      try {
        if (lifecycle.phase() !== 'attaching')
          await slowWork(hooks.report, 'prepareHistory', sessionId, () =>
            files.prepareHistory(sessionId, lifecycle.hostSignal())
          )
        root = DurableSessionStore.open<JsonValue>(directory, openOptions)
        const scratch =
          lifecycle.phase() === 'attaching'
            ? root.scratchOwnership()
            : undefined
        if (scratch !== undefined)
          return { state: 'scratch', operationId: scratch.operationId }
        const promotion = root.promotion()
        active =
          promotion === undefined
            ? directory
            : files.incarnation(sessionId, promotion.incarnation)
        const opened =
          active === directory
            ? root
            : DurableSessionStore.open<JsonValue>(active, openOptions)
        store = opened
        const index = root
        opened.finishHandoffDelivery(handoff =>
          recordHandoffDelivery(index, handoff)
        )
        const replacement = root
          .replacements()
          .find(plan => plan.step !== 'committed' && plan.step !== 'abandoned')
        if (replacement?.refusal !== undefined) {
          await abandonReplacement(root, replacement)
        } else if (replacement !== undefined) {
          opened.close()
          return {
            state: 'restarting',
            step:
              replacement.step === 'candidate-spawned'
                ? 'new-spawned'
                : replacement.step === 'source-stopped'
                  ? 'old-stopped'
                  : 'planned'
          }
        }
        if (
          timeStartup('deferred-repair', sessionId, () =>
            opened.pendingHistoryRepairs()
          ).includes('grok-finished-tools')
        ) {
          // The Keeper can keep running. Restore its saved tool memory on
          // first use, after the repair has made the history and state agree.
          deferred.add(sessionId)
          store.close()
          return { state: 'skipped' }
        }
        state = timeStartup('index-metadata', sessionId, () => {
          const next = opened.state()
          opened.historySummary()
          opened.restoreApprovalFacts()
          return next
        })
      } catch (error) {
        store?.close()
        return { state: 'failed', detail: storeOpenFailure(error) }
      } finally {
        if (store !== root) root?.close()
      }
      if (state.restart !== undefined || state.stopped) {
        if (state.restart !== undefined && !state.stopped) {
          const detail = await open(active, store, signal, onAcquired)
          if (detail === null) return { state: 'attached' }
          if (detail.failure.code === 'keeper-exited')
            return { state: 'skipped' }
          return { state: 'failed', detail }
        }
        try {
          await agentGone(store)
          if (lifecycle.phase() === 'attaching')
            hooks.onStoppedSession?.(sessionId, store.historySummary())
        } finally {
          store.close()
        }
        await takeAway(active, sessionId)
        return { state: 'skipped' }
      }
      const detail = await open(active, store, signal, onAcquired)
      return detail === null
        ? { state: 'attached' }
        : detail.failure.code === 'keeper-exited'
          ? { state: 'skipped' }
          : { state: 'failed', detail }
    })()
      .catch(
        (error): AttachOne => ({
          state: 'failed',
          detail: { ...failure('session-open-failed', String(error)), error }
        })
      )
      .then(result => {
        if (result.state !== 'failed') exitRetries.saved(sessionId)
        if (!wasDeferred) return result
        if (result.state === 'failed') {
          try {
            hooks.onFailure?.(sessionId, result.detail.failure, result.detail)
          } catch {
            // A failed observer cannot replace the attach result.
          }
        } else deferred.delete(sessionId)
        return result
      })
      .finally(() => attaching.delete(sessionId))
    attaching.set(sessionId, attempt)
    return attempt
  }

  const settled = () => Promise.allSettled(attaching.values())
  return {
    open,
    attachOne,
    settled,
    deferred: (id: SessionId) => deferred.has(id)
  }
}
export type Attach = ReturnType<typeof createAttach>
