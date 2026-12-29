import { historyChange } from '../../conversation/history.js'
import { sharedEntries } from '../../events/projection.js'
import type { Goal, SharedEntry } from '../../events/schema.js'
import type { JsonValue, ProviderId, SessionId } from '../../events/values.js'
import type { HostCommand } from '../commands.js'
import type { CommandResult } from '../ledger.js'
import type { DurableSessionStore } from '../session-store.js'
import type { SessionFiles } from './session-files.js'

export const createSessionLookup = (
  files: SessionFiles,
  prepare?: (id: SessionId) => Promise<unknown> | undefined
) => {
  const command = async (
    sessionId: SessionId,
    id: string,
    deferredPrompt?: Extract<HostCommand, { type: 'prompt' }>
  ) => {
    const migration = prepare?.(sessionId)
    if (migration !== undefined) await migration
    const index = files.open(sessionId)
    const plans = index.replacements()
    const promotion = index.promotion()
    // Undefined denotes the root store.
    const incarnations = [
      ...new Set([
        promotion?.incarnation,
        ...plans
          .filter(plan => plan.step === 'committed')
          .reverse()
          .map(plan => plan.result.to),
        undefined
      ])
    ]
    const opened: DurableSessionStore<JsonValue>[] = []
    try {
      let sawEcho = false
      let missing = false
      let current:
        | {
            echoed: boolean
            deferred: CommandResult | undefined
            stopped: boolean | undefined
            active: boolean
            providerId: ProviderId
            entry: Awaited<ReturnType<typeof index.ledger.getCommand>>
          }
        | undefined
      let deferredMatch: typeof current
      for (const incarnation of incarnations) {
        if (
          incarnation !== undefined &&
          incarnation !== promotion?.incarnation &&
          !files.has(sessionId, incarnation)
        ) {
          missing = true
          continue
        }
        const store =
          incarnation === undefined ? index : files.open(sessionId, incarnation)
        if (store !== index) opened.push(store)
        const stopped = store.state().stopped
        const entry = await store.ledger.getCommand(id)
        const echoed = store.messageArrived(id)
        const deferred =
          deferredPrompt === undefined
            ? undefined
            : store.deferredResult({
                id,
                command: deferredPrompt,
                owningTurnId: undefined,
                queued: undefined
              })
        const result = {
          echoed,
          deferred,
          stopped,
          providerId: store.definition.providerId,
          active: incarnation === promotion?.incarnation,
          entry
        }
        current ??= result
        sawEcho ||= echoed
        if (entry !== null)
          return { ...result, echoed: sawEcho, missing: false }
        if (deferred !== undefined) deferredMatch ??= result
      }
      if (current === undefined) throw new Error('No session store exists.')
      return { ...(deferredMatch ?? current), echoed: sawEcho, missing }
    } finally {
      for (const store of opened) store.close()
      index.close()
    }
  }

  const commandEvents = (sessionId: SessionId, commandId: string) =>
    files.withEach(sessionId, store => store.commandEvents(commandId))
  const lastTurn = (sessionId: SessionId, turnId: string) =>
    files
      .withEach(sessionId, store => {
        const entries = store.turnRows(turnId)
        if (entries.length === 0) return []
        return sharedEntries(
          sessionId,
          {
            definition: store.definition,
            entries: [...entries],
            resume: undefined,
            historyRevision: 0
          },
          false
        ).filter(
          (entry): entry is Extract<SharedEntry, { type: 'turn.completed' }> =>
            entry.type === 'turn.completed' && entry.turnId === turnId
        )
      })
      .at(-1)
  const approvalEvents = (sessionId: SessionId, approvalId: string) =>
    files.withEach(sessionId, store =>
      store.localEvents('approval_id', approvalId)
    )
  const hasEvent = (sessionId: SessionId, id: string) =>
    files.withEach(sessionId, store => store.localEvents('event_id', id))
      .length > 0
  const hasQuestion = (sessionId: SessionId, id: string) =>
    files.withEach(sessionId, store => (store.hasQuestion(id) ? [true] : []))
      .length > 0
  const savedBindings = (sessionId: SessionId) =>
    files.withEach(sessionId, store => store.savedBindings())
  const usageContext = (sessionId: SessionId, turnId: string | undefined) => {
    if (turnId === undefined) return null
    return (
      files
        .withEach(sessionId, store => {
          const context = store.usageContext(turnId)
          return context === undefined ? [] : [context]
        })
        .at(-1) ?? null
    )
  }
  const hasCompletedTurn = (sessionId: SessionId, turnId: string) =>
    files.withActive(sessionId, store => store.hasCompletedTurn(turnId))
  return {
    command,
    commandEvents,
    lastTurn,
    approvalEvents,
    hasEvent,
    hasQuestion,
    savedBindings,
    usageContext,
    hasCompletedTurn
  }
}

export type SessionLookup = ReturnType<typeof createSessionLookup>
