import type { SessionId } from '../../events/values.js'
import { type AgentResult, failure } from '../failed.js'
import { isSessionId } from '../files/session-files.js'
import type { ChangeContext } from './context.js'

/** Run one agent change under the session gate. */
export const createExclusive = (
  context: Pick<ChangeContext, 'files' | 'gates' | 'lifecycle' | 'roster'>
) => {
  const { lifecycle, gates, files, roster } = context
  const change = async (
    sessionId: SessionId,
    action: (directory: string) => Promise<AgentResult>
  ): Promise<AgentResult> => {
    if (
      lifecycle.phase() !== 'live' ||
      lifecycle.signal().aborted ||
      gates.isChanging(sessionId)
    )
      return {
        refused: failure(
          'session-busy',
          'The session cannot change agents right now.'
        ).failure
      }
    if (!isSessionId(sessionId))
      return {
        refused: failure('session-unavailable', 'Invalid Keeper session ID.')
          .failure
      }
    gates.startChange(sessionId)
    const pending = action(files.root(sessionId))
    // Keep the gate cleanup inside the tracked work.
    return lifecycle.track(
      (async () => {
        try {
          return await pending
        } catch (error) {
          return {
            refused: failure(
              'agent-change-failed',
              error instanceof Error ? error.message : String(error)
            ).failure
          }
        } finally {
          gates.endChange(sessionId)
          roster.get(sessionId)?.commands.notify()
        }
      })()
    )
  }

  return change
}
export type Exclusive = ReturnType<typeof createExclusive>
