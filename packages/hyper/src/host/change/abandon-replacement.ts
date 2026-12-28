import type { Failure, JsonValue, SessionId } from '../../events/values.js'
import { failure } from '../failed.js'
import { DurableSessionStore, type ReplacementPlan } from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { TakeAway } from './take-away.js'

/** Abandon a replacement and stop its candidate. */
export const createAbandonReplacement = (
  context: Pick<ChangeContext, 'files' | 'gates' | 'lifecycle'>,
  takeAway: TakeAway
) => {
  const { lifecycle, gates, files } = context
  const abandonReplacement = async (
    index: DurableSessionStore<JsonValue>,
    plan: ReplacementPlan
  ): Promise<void> => {
    await takeAway(
      files.incarnation(plan.input.sessionId, plan.result.to),
      plan.input.sessionId,
      'candidate'
    )
    index.saveReplacement({ ...plan, step: 'abandoned' })
  }

  async function abandonConversationReplacement(input: {
    sessionId: SessionId
    operationId: string
  }): Promise<
    { status: 'abandoned' | 'already-committed' } | { refused: Failure }
  > {
    if (lifecycle.phase() !== 'live' || gates.isChanging(input.sessionId))
      return {
        refused: failure('session-busy', 'The replacement is busy.').failure
      }
    const root = files.root(input.sessionId)
    const index = DurableSessionStore.open<JsonValue>(root)
    gates.startChange(input.sessionId)
    try {
      const plans = index.replacements()
      const plan = plans.find(
        plan => plan.input.operationId === input.operationId
      )
      if (plan === undefined)
        return {
          refused: failure(
            'replacement-unavailable',
            'The replacement does not exist.'
          ).failure
        }
      if (plan.step === 'committed') return { status: 'already-committed' }
      if (plan.step === 'abandoned') return { status: 'abandoned' }
      await abandonReplacement(index, plan)
    } finally {
      gates.endChange(input.sessionId)
      index.close()
    }
    return { status: 'abandoned' }
  }

  return { abandonReplacement, abandonConversationReplacement }
}
export type AbandonReplacement = ReturnType<typeof createAbandonReplacement>
