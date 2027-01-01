import type { JsonValue } from '../../events/values.js'
import type { LiveAgent } from '../agent/live.js'
import { failure } from '../failed.js'
import {
  DurableSessionStore,
  type ReplacementOutcome,
  type ReplacementPlan
} from '../session-store.js'
import type { ChangeContext } from './context.js'
import {
  type ChangeDiagnostic,
  measureChange,
  measureChangeAsync
} from './diagnostic.js'
import type { TakeAway } from './take-away.js'

/** Stop the source and promote the confirmed replacement. */
export const createPromoteCandidate = (
  context: Pick<ChangeContext, 'files' | 'lifecycle' | 'roster'>,
  takeAway: TakeAway
) => {
  const { files, roster, lifecycle } = context
  return async ({
    index,
    plan: initialPlan,
    candidate,
    root,
    source,
    signal,
    diagnostic,
    deferredConfirmation
  }: {
    index: DurableSessionStore<JsonValue>
    plan: ReplacementPlan
    candidate: LiveAgent
    root: string
    source: string
    signal: AbortSignal
    diagnostic?: ChangeDiagnostic | undefined
    deferredConfirmation: boolean
  }) => {
    let plan = initialPlan
    const { sessionId } = plan.input
    await measureChangeAsync(diagnostic, 'source-stop', () =>
      takeAway(source, sessionId)
    )
    signal.throwIfAborted()
    const change = plan.input.historyChange
    if (
      change !== null &&
      typeof change === 'object' &&
      !Array.isArray(change) &&
      change['kind'] === 'launch-settings-changed'
    ) {
      // The source has stopped. The candidate holds these prompts until promotion.
      const previous = DurableSessionStore.open<JsonValue>(source)
      try {
        for (const prompt of await previous.unsentDeferredPrompts())
          candidate.store.queueCommand(prompt, lifecycle.epoch() - 1)
      } finally {
        previous.close()
      }
    }
    signal.throwIfAborted()
    if (!candidate.ready)
      return {
        refused:
          candidate.failure ??
          failure('replacement-unavailable', 'The replacement agent exited.', {
            kind: 'provider-unavailable',
            provider: candidate.store.definition.providerId,
            sessionId
          }).failure
      }
    const result: ReplacementOutcome = {
      ...plan.result,
      status: deferredConfirmation ? 'pending' : 'confirmed',
      ...(plan.input.firstPrompt === undefined
        ? {}
        : {
            firstPrompt: 'pending',
            firstPromptCommandId: `replacement/${plan.input.operationId}`
          })
    }
    plan = { ...plan, step: 'committed', result }
    const prior = index.promotion()
    const predecessor =
      source === root ? index : DurableSessionStore.open<JsonValue>(source)
    try {
      const summary = predecessor.historySummary()
      const hasUserMessages =
        prior?.hasUserMessages === true || summary.hasUserMessages === true
      // The root still selects the predecessor if the host exits here.
      // A retry rebuilds this candidate checkpoint before making it visible.
      const inheritedHandoff =
        (plan.input.mode.kind === 'relaunch' ||
          (plan.resume !== undefined &&
            plan.resume.vendorSessionId ===
              predecessor.state().resume?.vendorSessionId)) &&
        candidate.store.definition.providerId ===
          predecessor.definition.providerId
          ? predecessor.state().pendingHandoff
          : null
      measureChange(diagnostic, 'candidate-head', () =>
        candidate.store.preparePromotion(
          summary,
          predecessor.historyRevision(),
          plan,
          inheritedHandoff
        )
      )
      measureChange(diagnostic, 'root-promotion', () =>
        files.promoteReplacement(
          index,
          plan,
          (prior?.historyBase ?? 0) + predecessor.historyRevision() + 1,
          hasUserMessages
        )
      )
    } finally {
      if (predecessor !== index) predecessor.close()
    }
    roster.promote(sessionId, candidate)
    candidate.commands.notify()
    return result
  }
}
