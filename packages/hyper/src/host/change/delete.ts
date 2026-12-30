import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { JsonValue, SessionId } from '../../events/values.js'
import { type AgentResult, failure } from '../failed.js'
import { removeSessionView } from '../files/session-view-updates.js'
import { DurableSessionStore } from '../session-store.js'
import type { ChangeContext } from './context.js'
import { changeDiagnostic } from './diagnostic.js'
import type { Exclusive } from './exclusively.js'
import type { TakeAway } from './take-away.js'

/** Stop an agent or delete its session under the change gate. */
export const createDelete = ({
  context,
  change,
  takeAway
}: {
  context: Pick<ChangeContext, 'files' | 'roster' | 'hooks'>
  change: Exclusive
  takeAway: TakeAway
}) => {
  const { files, roster } = context
  function deleteSession(input: {
    sessionId: SessionId
  }): Promise<AgentResult> {
    const diagnostic = changeDiagnostic(
      context.hooks.report,
      'deleteSession',
      input.sessionId
    )
    const gate = diagnostic('change-gate')
    let entered = false
    const result = change(input.sessionId, async root => {
      entered = true
      gate()
      if (
        !(await stat(root).catch(error => {
          if (
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )
            return null
          throw error
        }))
      ) {
        files.invalidatePastViews(input.sessionId)
        removeSessionView(root)
        return { ok: true }
      }
      const directory = files.withIndex(input.sessionId, index => {
        const plans = index.replacements()
        return plans.some(
          plan => plan.step !== 'committed' && plan.step !== 'abandoned'
        )
          ? null
          : files.active(input.sessionId)
      })
      if (directory === null)
        return {
          refused: failure(
            'replacement-in-progress',
            'The session is replacing its agent.'
          ).failure
        }
      // A temporary session given up while its fork was awaited still has its
      // agent as a candidate. Its pump must let go before the Keeper stops.
      await takeAway(
        directory,
        input.sessionId,
        roster.get(input.sessionId, 'candidate') === undefined
          ? 'active'
          : 'candidate',
        diagnostic
      )
      const removed = diagnostic('folder-remove')
      try {
        await files.removeSessionFiles(input.sessionId)
        removeSessionView(root)
        files.invalidatePastViews(input.sessionId)
        removed()
      } catch (error) {
        removed('error', error)
        throw error
      }
      return { ok: true }
    })
    void result.then(
      value => {
        if (!entered) gate('error', 'refused' in value ? value.refused : value)
      },
      error => {
        if (!entered) gate('error', error)
      }
    )
    return result
  }

  function stopAgent(input: { sessionId: SessionId }): Promise<AgentResult> {
    const diagnostic = changeDiagnostic(
      context.hooks.report,
      'stopAgent',
      input.sessionId
    )
    const gate = diagnostic('change-gate')
    let entered = false
    const result = change(input.sessionId, async () => {
      entered = true
      gate()
      const directory = files.active(input.sessionId)
      const store = DurableSessionStore.open<JsonValue>(directory)
      try {
        const live = roster.get(input.sessionId)
        if (live !== undefined && store.state().activeTurnId !== null) {
          const interrupted = diagnostic('interrupt')
          await live.commands
            .send(randomUUID(), { type: 'interrupt', reason: 'stop' })
            .then(
              () => interrupted(),
              error => interrupted('error', error)
            )
        }
        await takeAway(directory, input.sessionId, 'active', diagnostic)
        store.markStopped()
        return { ok: true }
      } finally {
        store.close()
      }
    })
    void result.then(
      value => {
        if (!entered) gate('error', 'refused' in value ? value.refused : value)
      },
      error => {
        if (!entered) gate('error', error)
      }
    )
    return result
  }

  return { deleteSession, stopAgent }
}
