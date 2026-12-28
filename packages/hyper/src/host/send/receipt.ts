import type { JsonValue, SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { LiveAgent } from '../agent/live.js'
import { unavailableResume } from '../agent/missing-resume.js'
import { failure } from '../failed.js'
import type { SessionFiles } from '../files/session-files.js'
import type { SessionLookup } from '../files/session-lookup.js'
import type { CommandResult } from '../ledger.js'
import type { Lifecycle } from '../lifecycle.js'
import type { Roster } from '../roster.js'
import type { DurableSessionStore } from '../session-store.js'

/** Find the saved outcome of a command without sending it again. */
export const createReceipts = ({
  lookup,
  files,
  roster,
  lifecycle
}: {
  lookup: SessionLookup
  files: SessionFiles
  roster: Roster<LiveAgent>
  lifecycle: Lifecycle
}) => {
  const finishPrompt = async ({
    sessionId,
    id,
    receipt,
    live,
    from,
    batch = false
  }: {
    sessionId: SessionId
    id: string
    receipt: CommandResult
    live: LiveAgent | undefined
    from: number
    batch?: boolean
  }): Promise<CommandResult & { turnId?: string }> => {
    if (!lifecycle.acceptsCommands())
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager has released this folder.',
        { sessionId }
      )
    const active = live !== undefined && roster.get(sessionId) === live
    const find = <T>(
      look: (
        store: DurableSessionStore<JsonValue>,
        after: number
      ) => T | undefined
    ): T | undefined =>
      active
        ? look(live.store, from)
        : files.withEach(sessionId, store => {
            const value = look(store, -1)
            return value === undefined ? [] : [value]
          })[0]
    const turn = find((store, after) => store.promptStart(id, after))
    const rejected =
      (batch || turn === undefined) &&
      find((store, after) =>
        store.promptRejected(id, after) ? true : undefined
      )
    if (
      turn !== undefined &&
      (!batch ||
        (!rejected &&
          receipt.delivery !== 'partial' &&
          receipt.delivery !== 'unknown' &&
          receipt.resumeMissing !== true))
    ) {
      const { refused: _, resumeMissing: __, ...confirmed } = receipt
      return { ...confirmed, turnId: turn.turnId }
    }
    const saved = await lookup.command(sessionId, id)
    const current = saved.entry?.result
    const rejection: Pick<CommandResult, 'promptRejected'> = batch
      ? { promptRejected: true }
      : {}
    const final: CommandResult = rejected
      ? {
          ...receipt,
          ...rejection,
          refused:
            receipt.refused ??
            find((store, after) => store.promptRejection(id, after)) ??
            failure('prompt-rejected', 'The agent refused to start the turn.')
              .failure
        }
      : receipt.delivery === 'written' || current?.delivery === 'written'
        ? { ...receipt, delivery: 'unknown' }
        : receipt
    if (
      active &&
      saved.active &&
      current !== undefined &&
      (current.delivery !== final.delivery ||
        current.refused?.code !== final.refused?.code ||
        current.promptRejected !== final.promptRejected)
    )
      await live.store.ledger.recordCommandResult(id, final)
    return final
  }

  function promptDelivery(
    sessionId: SessionId,
    id: string
  ):
    | { state: 'confirmed'; evidence: JsonValue }
    | { state: 'handed-over' }
    | { state: 'unknown' } {
    const evidence = files.withEach(sessionId, store => {
      const found = store.promptConfirmed(id)
      return found === undefined ? [] : [found]
    })
    if (evidence.length > 0)
      return { state: 'confirmed', evidence: evidence[0] as JsonValue }
    const live = roster.get(sessionId)
    return live?.ready === true &&
      live.child !== null &&
      live.store.userMessage(id) !== undefined
      ? { state: 'handed-over' }
      : { state: 'unknown' }
  }

  async function promptReceipt(
    sessionId: SessionId,
    id: string,
    receipt: CommandResult,
    active: boolean
  ) {
    const live = active ? roster.get(sessionId) : undefined
    const pending = live?.prompts.wait(id)
    if (pending !== undefined && live !== undefined && live.ready)
      await Promise.race([pending, live.result])
    return finishPrompt({ sessionId, id, receipt, live, from: -1 })
  }

  async function answerReceipt(
    sessionId: SessionId,
    commandId: string
  ): Promise<CommandResult | null> {
    return (
      (await roster.get(sessionId)?.store.ledger.getCommand(commandId))
        ?.result ?? null
    )
  }

  const wasNotSubmitted = async (sessionId: SessionId, id: string) => {
    const { entry, missing } = await lookup.command(sessionId, id)
    return (
      !missing &&
      (entry === null ||
        entry.unsubmitted === true ||
        entry.result?.delivery === 'not-written')
    )
  }

  const batchTurn = (sessionId: SessionId, id: string) =>
    files.withEach(sessionId, store => {
      const turn = store.promptConfirmation(id)
      return turn === undefined ? [] : [turn.turnId]
    })[0]

  const batchResult = async (
    sessionId: SessionId,
    id: string
  ): Promise<CommandResult | undefined> => {
    const saved = (await lookup.command(sessionId, id)).entry?.result
    return files.withActive(sessionId, store => {
      const refused = unavailableResume(store)
      if (store.promptRejected(id))
        return {
          delivery: saved?.delivery ?? 'written',
          refused:
            refused ??
            saved?.refused ??
            failure('prompt-rejected', 'The agent refused to start the turn.')
              .failure,
          promptRejected: true,
          ...(refused?.kind === 'conversation-missing'
            ? { resumeMissing: true }
            : {})
        }
      if (refused?.kind === 'conversation-missing')
        return {
          delivery: saved?.delivery ?? 'unknown',
          refused,
          resumeMissing: true
        }
      return saved
    })
  }

  return {
    batchResult,
    batchTurn,
    finishPrompt,
    promptDelivery,
    promptReceipt,
    answerReceipt,
    wasNotSubmitted
  }
}
export type Receipts = ReturnType<typeof createReceipts>
