import type { Failure, JsonValue } from '../../events/values.js'
import type { AnyProvider, ResumeHandle } from '../../providers/contract.js'
import type { DurableSessionStore } from '../session-store.js'
import type { LiveAgent } from './live.js'

export const ephemeralConversationLost = 'ephemeral-conversation-lost'

/** An ephemeral fork can only be driven through the agent that created it. */
export const ephemeralResumeRefusal = (
  provider: AnyProvider | undefined,
  resume: ResumeHandle | undefined,
  running: boolean
): Failure | undefined =>
  resume === undefined ||
  provider?.agent.isProcessLocalResume?.(resume) !== true
    ? undefined
    : running
      ? {
          code: 'ephemeral-relaunch-unavailable',
          kind: 'invalid-request',
          provider: provider.id,
          message:
            'This change requires a restart, but the ephemeral conversation exists only in its running agent.'
        }
      : {
          code: ephemeralConversationLost,
          kind: 'conversation-missing',
          provider: provider.id,
          message:
            'The ephemeral conversation ended with its agent and cannot be resumed.'
        }

/** Describe a saved resume the harness could not confirm. */
export const unavailableResume = (
  store: DurableSessionStore<JsonValue>
): Failure | undefined => {
  const { resumeStatus, resumeFailure } = store.state()
  if (resumeStatus !== 'missing' && resumeStatus !== 'unknown') return
  const missing = resumeStatus === 'missing'
  return {
    ...resumeFailure,
    code:
      resumeFailure?.code ??
      (missing ? 'resume-target-missing' : 'resume-unconfirmed'),
    kind: missing ? 'conversation-missing' : 'provider-unavailable',
    provider: store.definition.providerId,
    message:
      resumeFailure?.message ??
      (missing
        ? 'The vendor could not find the saved conversation.'
        : 'The vendor could not confirm the saved conversation.')
  }
}

/** Describe a missing conversation from its live or saved state. */
export const missingResume = (live: LiveAgent): Failure | undefined =>
  live.failure?.code === 'resume-target-missing'
    ? {
        ...live.failure,
        kind: 'conversation-missing',
        provider: live.store.definition.providerId
      }
    : unavailableResume(live.store)
