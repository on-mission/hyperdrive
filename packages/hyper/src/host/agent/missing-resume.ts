import type { Failure, JsonValue } from '../../events/values.js'
import type { DurableSessionStore } from '../session-store.js'
import type { LiveAgent } from './live.js'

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
