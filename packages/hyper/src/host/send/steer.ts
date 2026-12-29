import type { SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import type { LiveAgent } from '../agent/live.js'
import type { SessionHistory } from '../files/session-history.js'
import type { SessionLookup } from '../files/session-lookup.js'
import type { CommandResult } from '../ledger.js'
import type { Lifecycle } from '../lifecycle.js'
import type { Roster } from '../roster.js'
import type { Attempt } from './types.js'

/** Send steers and find out whether the agent accepted them. */
export const createSteers = ({
  lookup,
  history,
  roster,
  lifecycle
}: {
  lookup: SessionLookup
  history: SessionHistory
  roster: Roster<LiveAgent>
  lifecycle: Lifecycle
}) => {
  const waitForSteer = async (
    sessionId: SessionId,
    live: LiveAgent,
    id: string,
    signal: AbortSignal,
    turnId?: string | null,
    stopRequested = live.queueHeld
  ): Promise<CommandResult | undefined> => {
    let result: CommandResult | undefined
    let echoed: boolean
    for (;;) {
      const observed = live.progress
      result = (await live.store.ledger.getCommand(id))?.result
      echoed = live.store.messageArrived(id)
      if (
        result?.steer !== undefined ||
        result?.delivery === 'unknown' ||
        result?.delivery === 'partial' ||
        echoed
      )
        break
      const stopped =
        turnId != null &&
        stopRequested() &&
        live.store.state().activeTurnId !== turnId
      if (
        !stopped &&
        (await endedOrWait(live, observed, roster, signal)) === 'waiting'
      )
        continue
      const receipt = await lookup.command(sessionId, id)
      result = receipt.entry?.result
      echoed = receipt.echoed
      break
    }
    if (echoed) return { delivery: 'written', steer: 'accepted' }
    if (
      result?.steer !== undefined ||
      result?.delivery === 'unknown' ||
      result?.delivery === 'partial'
    )
      return result
    signal.throwIfAborted()
    if (!lifecycle.acceptsCommands())
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager has released this folder.',
        { sessionId }
      )
    return undefined
  }

  async function steerHandover(
    sessionId: SessionId,
    id: string,
    wait = false,
    stopRequested?: () => boolean
  ) {
    const signal = lifecycle.signal()
    const live = roster.get(sessionId)
    const { entry, stopped, echoed, missing } = await lookup.command(
      sessionId,
      id
    )
    let gone = stopped
    let steer = entry?.result?.steer
    let result = entry?.result
    let delivery = result?.delivery
    if (steer === 'accepted' || echoed)
      return { outcome: 'delivered', gone } as const
    // A restarted agent cannot answer a steer owned by its predecessor.
    if (wait && steer === undefined && !gone && entry?.owningTurnId != null) {
      const previousHistory = history.read({ sessionId, raw: false })
      for (const item of previousHistory.entries) {
        if (
          item.type !== 'batch' ||
          item.incarnation === previousHistory.definition.incarnation
        )
          continue
        if (
          item.batch.display.some(
            output => output.key === `message/${item.incarnation}/${id}`
          ) &&
          history.confirmedMessage(sessionId, item.incarnation, id)
        )
          return { outcome: 'delivered', gone } as const
        gone ||=
          item.batch.starts?.some(
            start => start.turnId === entry.owningTurnId
          ) === true
      }
    }
    if (
      wait &&
      live !== undefined &&
      !gone &&
      entry !== null &&
      entry.unsubmitted !== true &&
      delivery !== 'not-written' &&
      delivery !== 'unknown' &&
      delivery !== 'partial' &&
      steer === undefined
    ) {
      result = await waitForSteer(
        sessionId,
        live,
        id,
        signal,
        entry.owningTurnId,
        stopRequested
      )
      steer = result?.steer
      delivery = result?.delivery
      if (steer === undefined)
        gone = (await lookup.command(sessionId, id)).stopped
    }
    if (steer === 'accepted') return { outcome: 'delivered', gone } as const
    if (entry === null && missing) return { outcome: 'unknown', gone } as const
    if (
      steer === 'missed' ||
      entry === null ||
      entry.unsubmitted === true ||
      entry.result?.delivery === 'not-written'
    )
      return { outcome: 'missed', gone } as const
    return {
      outcome:
        gone || delivery === 'unknown' || delivery === 'partial'
          ? 'unknown'
          : 'pending',
      gone,
      ...(result?.refused === undefined ? {} : { failure: result.refused })
    } as const
  }

  const send = async ({
    input,
    live,
    signal
  }: Attempt): Promise<CommandResult> => {
    const turnId = input.owningTurnId ?? live.store.state().activeTurnId
    const delivery = await live.commands.send(
      input.id,
      input.command,
      input.owningTurnId,
      input.queued,
      input.messageId
    )
    if (delivery.refused !== undefined || delivery.delivery === 'not-written')
      return delivery
    const result = await waitForSteer(
      input.sessionId,
      live,
      input.id,
      signal,
      turnId,
      input.stopRequested
    )
    if (result !== undefined) return result
    return { ...delivery, delivery: 'unknown' }
  }
  return { send, handover: steerHandover }
}
export type Steers = ReturnType<typeof createSteers>
