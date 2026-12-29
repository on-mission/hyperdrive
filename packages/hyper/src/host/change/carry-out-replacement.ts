import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Failure, JsonValue, SessionId } from '../../events/values.js'
import { failureFields, HyperFailure } from '../../failure.js'
import type { KeeperClient } from '../../keeper/client.js'
import { connectKeeper } from '../../keeper/client.js'
import type { Incarnation } from '../../keeper/record.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import type { LiveAgent } from '../agent/live.js'
import { unavailableResume } from '../agent/missing-resume.js'
import { launchProvider, workingFolder } from '../agent/start-input.js'
import { failure } from '../failed.js'
import {
  DurableSessionStore,
  type ReplacementOutcome,
  type ReplacementPlan
} from '../session-store.js'
import { storeOpenFailure } from '../store-migrations/stores.js'
import type { AbandonReplacement } from './abandon-replacement.js'
import type { Attach } from './attach.js'
import type { ChangeContext } from './context.js'
import { type ChangeDiagnostic, measureChangeAsync } from './diagnostic.js'
import type { Fork } from './fork.js'
import { pendingHandoffRestart } from './handoff-restart.js'
import type { LaunchAgent } from './launch-agent.js'
import { createPromoteCandidate } from './promote-candidate.js'
import type { TakeAway } from './take-away.js'

const replacementRefusal = (code: string, error: unknown): Failure => {
  if (!(error instanceof HyperFailure))
    return {
      code,
      message: error instanceof Error ? error.message : String(error),
      kind: 'other'
    }
  const { refusal: _refusal, ...data } = failureFields(error)
  return { code, ...data } as Failure
}

/** Carry a saved replacement plan until it commits or is refused. */
export const createCarryOutReplacement = ({
  context,
  takeAway,
  launchAgent,
  attach,
  forkConversation,
  abandonment
}: {
  context: Pick<
    ChangeContext,
    | 'files'
    | 'lifecycle'
    | 'nodeBinary'
    | 'providerFor'
    | 'roster'
    | 'runner'
    | 'socketRoot'
  >
  takeAway: TakeAway
  launchAgent: LaunchAgent
  attach: Attach
  forkConversation: Fork
  abandonment: AbandonReplacement
}) => {
  const { files, roster, lifecycle, providerFor, runner } = context
  const { run } = runner
  const { open } = attach
  const { abandonReplacement } = abandonment
  const promoteCandidate = createPromoteCandidate(context, takeAway)
  const startCandidate = async ({
    index,
    plan: initialPlan,
    provider,
    directory,
    sessionId
  }: {
    index: DurableSessionStore<JsonValue>
    plan: ReplacementPlan
    provider: Provider
    directory: string
    sessionId: SessionId
  }) => {
    let plan = initialPlan
    const exists = (
      await stat(join(directory, 'session.sqlite')).catch(() => null)
    )?.isFile()
    if (exists) {
      const signal = lifecycle.signal()
      const attachSignal = lifecycle.attachSignal()
      const repairSignal =
        attachSignal === undefined
          ? signal
          : AbortSignal.any([signal, attachSignal])
      try {
        await files.prepareHistory(
          sessionId,
          repairSignal,
          true,
          plan.result.to
        )
      } catch (cause) {
        repairSignal.throwIfAborted()
        if (
          cause instanceof HyperFailure &&
          (cause.kind === 'store-migration-failed' ||
            cause.kind === 'cancelled')
        )
          throw cause
        throw new HyperFailure(
          'store-migration-failed',
          storeOpenFailure(cause).failure.message,
          { sessionId, cause }
        )
      }
      repairSignal.throwIfAborted()
      if (lifecycle.phase() !== 'live')
        throw new HyperFailure('cancelled', 'The host is releasing the folder.')
    }
    const store = exists
      ? files.openDirectory(directory)
      : DurableSessionStore.create<JsonValue>(directory, plan.definition)
    let keeper: KeeperClient | undefined
    try {
      if (plan.resume !== undefined && store.state().resumeBase === undefined)
        store.setInitialResume(plan.resume)
      if (
        plan.fork?.runsIn === 'candidate' &&
        store.state().forkBase === undefined
      )
        store.setInitialFork(plan.fork.source, plan.fork.point)
      keeper =
        (await connectKeeper(directory)) ??
        (await launchAgent({
          directory,
          store,
          spec: launchProvider(provider, {
            socketRoot: context.socketRoot,
            nodeBinary: context.nodeBinary,
            sessionId,
            incarnation: plan.result.to,
            settings: plan.definition.settings,
            tools: plan.definition.declaredTools,
            folder: workingFolder(plan.definition.settings),
            ...(plan.resume !== undefined
              ? { mode: 'resume' as const, resume: plan.resume, body: null }
              : plan.fork?.runsIn === 'candidate'
                ? {
                    mode: 'fork' as const,
                    source: plan.fork.source,
                    point: plan.fork.point
                  }
                : { mode: 'new' as const })
          }),
          provider
        }))
      plan = { ...plan, step: 'candidate-spawned' }
      index.saveReplacement(plan)
    } catch (error) {
      try {
        keeper?.close()
      } finally {
        store.close()
      }
      throw error
    }
    const result = await run(store, keeper, provider, false)
    if (result !== null) return { plan, refused: result.failure }
    const candidate = roster.get(sessionId, 'candidate')
    if (candidate?.store !== store)
      throw new Error('The replacement candidate was stopped during startup.')
    return { plan, candidate }
  }

  const confirmCandidate = async ({
    plan,
    candidate,
    sessionId
  }: {
    plan: ReplacementPlan
    candidate: LiveAgent
    sessionId: SessionId
  }) => {
    for (;;) {
      const state = candidate.store.state()
      const status = state.resumeStatus
      if (
        plan.fork?.runsIn === 'candidate' &&
        state.resume !== undefined &&
        state.resume.vendorSessionId === plan.fork.source.vendorSessionId
      )
        throw new Error(
          'The vendor returned the source conversation as its fork.'
        )
      if (status === 'missing') {
        const refused = unavailableResume(candidate.store)
        if (refused !== undefined) {
          const original = state.resumeFailure
          return {
            refused: {
              ...refused,
              code: 'resume-target-missing',
              ...(original === undefined
                ? {}
                : { detail: original.detail ?? original })
            }
          }
        }
      }
      if (
        (plan.fork?.runsIn === 'candidate'
          ? state.resume !== undefined
          : plan.resume === undefined) ||
        status === 'confirmed' ||
        status === 'pending-first-turn'
      ) {
        return { deferredConfirmation: status === 'pending-first-turn' }
      }
      if (status === 'unknown') {
        if (plan.input.mode.kind === 'relaunch')
          return { refused: unavailableResume(candidate.store)! }
        throw new Error('The replacement connection has not confirmed resume.')
      }
      const ended = await endedOrWait(candidate)
      if (ended !== 'waiting') {
        const refused =
          ended?.failure ??
          failure('replacement-unavailable', 'The replacement agent exited.', {
            kind: 'provider-unavailable',
            provider: candidate.store.definition.providerId,
            sessionId
          }).failure
        return { refused }
      }
    }
  }

  const finishReplacement = async (
    index: DurableSessionStore<JsonValue>,
    original: ReplacementPlan,
    diagnostic?: ChangeDiagnostic
  ): Promise<ReplacementOutcome | { refused: Failure }> => {
    let plan = original
    const signal = lifecycle.signal()
    signal.throwIfAborted()
    const { sessionId } = plan.input
    if (plan.step === 'committed') return plan.result
    const provider = providerFor(plan.definition.providerId)
    if (provider === undefined)
      return {
        refused: failure(
          'replacement-unavailable',
          'The replacement provider is unavailable.'
        ).failure
      }
    const root = files.root(sessionId)
    const source = files.active(sessionId)
    const directory = files.incarnation(plan.input.sessionId, plan.result.to)
    const sameConversation =
      (plan.input.mode.kind === 'resume' ||
        (plan.input.mode.kind === 'relaunch' && plan.resume !== undefined)) &&
      plan.definition.providerId ===
        (roster.get(sessionId)?.store.definition.providerId ??
          index.definition.providerId) &&
      (plan.input.mode.kind !== 'resume' ||
        plan.input.mode.resume === undefined ||
        plan.input.mode.resume.vendorSessionId ===
          roster.get(sessionId)?.store.state().resume?.vendorSessionId)
    if (plan.step === 'planned' && sameConversation) {
      await takeAway(source, sessionId)
      plan = { ...plan, step: 'source-stopped' }
      index.saveReplacement(plan)
    }
    if (plan.fork?.runsIn === 'source' && plan.resume === undefined) {
      if (!roster.has(sessionId)) {
        const attached = await open(source, files.openDirectory(source))
        if (attached !== null) return { refused: attached.failure }
      }
      const point = plan.fork.point
      const result = await measureChangeAsync(diagnostic, 'vendor-fork', () =>
        forkConversation(
          {
            sessionId,
            operationId: `replacement/${plan.input.operationId}`,
            expected: plan.input.expected,
            point
          },
          true
        )
      )
      if (!('resume' in result)) {
        const refused =
          'refused' in result
            ? result.refused
            : failure(
                'fork-unknown',
                'The previous fork may have been delivered.'
              ).failure
        return { refused }
      }
      plan = { ...plan, resume: result.resume }
      index.saveReplacement(plan)
    }
    const existing = roster.get(sessionId, 'candidate')
    const started =
      existing === undefined
        ? await measureChangeAsync(diagnostic, 'candidate-start', () =>
            startCandidate({ index, plan, provider, directory, sessionId })
          )
        : { plan, candidate: existing }
    if ('refused' in started) return { refused: started.refused }
    const confirmed = await measureChangeAsync(
      diagnostic,
      'candidate-confirm',
      () =>
        confirmCandidate({
          plan: started.plan,
          candidate: started.candidate,
          sessionId
        })
    )
    if ('refused' in confirmed) return { refused: confirmed.refused }
    return promoteCandidate({
      index,
      plan: started.plan,
      candidate: started.candidate,
      root,
      source,
      signal,
      diagnostic,
      deferredConfirmation: confirmed.deferredConfirmation
    })
  }

  const trackReplacement = async (
    index: DurableSessionStore<JsonValue>,
    plan: ReplacementPlan,
    diagnostic?: ChangeDiagnostic
  ) => {
    const signal = lifecycle.signal()
    const pending = (async () => {
      const finish = (attempt: ReplacementPlan) =>
        finishReplacement(index, attempt, diagnostic).catch(error => {
          // A failed upgrade leaves the saved candidate recoverable. Refusing
          // the replacement here would abandon it and stop its Keeper.
          if (
            error instanceof HyperFailure &&
            error.kind === 'store-migration-failed'
          )
            throw error
          return {
            refused: replacementRefusal('replacement-unavailable', error)
          }
        })
      let result = await finish(plan)
      if (
        'refused' in result &&
        result.refused.kind === 'conversation-missing' &&
        plan.input.mode.kind === 'relaunch' &&
        plan.resume !== undefined &&
        lifecycle.phase() === 'live' &&
        !signal.aborted
      ) {
        const source = files.openDirectory(files.active(plan.input.sessionId))
        try {
          const restart = pendingHandoffRestart(files, source, true)
          if ('fresh' in restart && restart.fresh) {
            await takeAway(
              files.incarnation(plan.input.sessionId, plan.result.to),
              plan.input.sessionId,
              'candidate'
            )
            const to = randomUUID() as Incarnation
            const { resume: _failedResume, ...fresh } = plan
            plan = {
              ...fresh,
              definition: { ...plan.definition, incarnation: to },
              result: { ...plan.result, to },
              step: 'source-stopped'
            }
            index.saveReplacement(plan)
            result = await finish(plan)
          }
        } finally {
          source.close()
        }
      }
      if (
        'refused' in result &&
        lifecycle.phase() === 'live' &&
        !signal.aborted
      ) {
        const latest =
          index
            .replacements()
            .find(
              saved => saved.input.operationId === plan.input.operationId
            ) ?? plan
        if (latest.step !== 'committed') {
          const refused = { ...latest, refusal: result.refused }
          // Save the refusal before stopping, so a new host can finish cleanup.
          index.saveReplacement(refused)
          await abandonReplacement(index, refused)
        }
      }
      return result
    })()
    return lifecycle.track(pending)
  }

  return { trackReplacement }
}
export type CarryOutReplacement = ReturnType<typeof createCarryOutReplacement>
