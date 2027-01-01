import type { JsonValue, SessionId } from '../../events/values.js'
import type { BeforeResume } from '../../providers/contract.js'
import {
  ephemeralConversationLost,
  missingResume
} from '../agent/missing-resume.js'
import { type AgentResult, failure } from '../failed.js'
import { DurableSessionStore } from '../session-store.js'
import type { AbandonReplacement } from './abandon-replacement.js'
import type { Attach } from './attach.js'
import type { ChangeContext } from './context.js'
import type { Restart } from './restart.js'

/** Attach or restart the agent when a session needs it. */
export const createEnsure = ({
  context,
  attach,
  restartAgent,
  abandonment
}: {
  context: Pick<ChangeContext, 'files' | 'lifecycle' | 'roster'>
  attach: Attach
  restartAgent: Restart
  abandonment: AbandonReplacement
}) => {
  const { roster, lifecycle, files } = context
  const { attachOne } = attach
  const { abandonConversationReplacement } = abandonment
  const restartForPrompt = async (
    sessionId: SessionId,
    beforeResume?: BeforeResume
  ): Promise<AgentResult> => {
    const result = await restartAgent({
      sessionId,
      ...(beforeResume === undefined ? {} : { beforeResume })
    })
    if (
      'refused' in result &&
      result.refused.kind === 'conversation-missing' &&
      result.refused.code !== ephemeralConversationLost
    )
      return restartAgent({
        sessionId,
        missingHandoffTarget: result.refused
      })
    return result
  }

  const continuing = new Map<SessionId, Promise<AgentResult>>()
  /**
   * `beforeResume`: a goal call to start a stopped agent with, where its
   * provider takes one; `startedWith` then names it.
   */
  const ensureAgent = (
    sessionId: SessionId,
    retryMissing = false,
    beforeResume?: BeforeResume
  ): Promise<AgentResult> => {
    const live = roster.get(sessionId)
    if (
      live?.ready &&
      (!retryMissing || missingResume(live) === undefined) &&
      !lifecycle.signal().aborted
    )
      return Promise.resolve({ ok: true })
    if (lifecycle.phase() !== 'live' || lifecycle.signal().aborted)
      return Promise.resolve({
        refused: failure('host-releasing', 'The host is not admitting work.')
          .failure
      })
    const previous = continuing.get(sessionId)
    if (previous !== undefined) return previous
    const attempt = (async (): Promise<AgentResult> => {
      const result = await attachOne(sessionId, lifecycle.hostSignal())
      if (result.state === 'attached') {
        const attached = roster.get(sessionId)
        const unavailable =
          attached === undefined ? undefined : missingResume(attached)
        if (!retryMissing || unavailable === undefined) return { ok: true }
        return unavailable.kind === 'conversation-missing'
          ? restartForPrompt(sessionId)
          : { refused: unavailable }
      }
      if (result.state === 'failed') return { refused: result.detail.failure }
      if (result.state === 'restarting') {
        const root = files.root(sessionId)
        const index = DurableSessionStore.open<JsonValue>(root)
        try {
          const plan = index
            .replacements()
            .find(
              item => item.step !== 'committed' && item.step !== 'abandoned'
            )
          if (plan !== undefined) {
            const abandoned = await abandonConversationReplacement({
              sessionId,
              operationId: plan.input.operationId
            })
            if ('refused' in abandoned) return abandoned
          }
        } finally {
          index.close()
        }
      }
      if (roster.get(sessionId)?.ready) return { ok: true }
      return restartForPrompt(sessionId, beforeResume)
    })().finally(() => continuing.delete(sessionId))
    continuing.set(sessionId, attempt)
    return attempt
  }

  return ensureAgent
}
export type Ensure = ReturnType<typeof createEnsure>
