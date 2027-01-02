import type { JsonValue, SessionId } from '../../events/values.js'
import type { DurableSessionStore, PendingHandoff } from '../session-store.js'
import type { SessionFiles } from './session-files.js'

export const loadLegacyHandoff = (
  files: SessionFiles,
  store: DurableSessionStore<JsonValue>
): void => {
  if (store.state().pendingHandoff !== undefined) return
  files.withIndex(store.definition.sessionId, index => {
    const plan = index
      .replacements()
      .findLast(plan => plan.step === 'committed')
    if (plan !== undefined) store.loadLegacyHandoff(plan)
  })
}

export const handoffDelivered = (
  files: SessionFiles,
  sessionId: SessionId,
  handoff: PendingHandoff
): void => {
  files.withIndex(sessionId, index => recordHandoffDelivery(index, handoff))
}

export const recordHandoffDelivery = (
  index: DurableSessionStore<JsonValue>,
  handoff: PendingHandoff
): void => {
  const plan = index
    .replacements()
    .findLast(
      plan =>
        plan.step === 'committed' &&
        plan.result.firstPrompt === 'pending' &&
        (handoff.operationId === undefined
          ? plan.input.firstPrompt?.text === handoff.text
          : plan.input.operationId === handoff.operationId)
    )
  if (plan === undefined) return
  const { firstPrompt: _firstPrompt, ...result } = plan.result
  index.saveReplacement({ ...plan, result })
}
