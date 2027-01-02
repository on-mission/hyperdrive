import type { JsonValue } from '../../events/values.js'
import type { Seq } from '../../keeper/record.js'
import type { PumpEffects } from '../pump.js'

type Result = Parameters<NonNullable<PumpEffects<JsonValue>['steerResult']>>[0]
type Queued = Extract<Result, { type: 'steer-queued' }>
type Pending = {
  queued: boolean
  accepted: boolean
  delivered: boolean
  turnId: string | null
  originTurnId: string | null
  stopIds?: readonly string[]
}

/** Which steers are still undecided. The caller wakes whoever waits on them. */
export const createOpenSteers = (input: {
  hasCompletedTurn: (id: string, before?: Seq) => boolean
  mayStaySilent: boolean
}) => {
  const pendingSteers = new Map<string, Pending>()
  return {
    submitted(id: string, originTurnId: string | null) {
      if (!pendingSteers.has(id))
        pendingSteers.set(id, {
          queued: false,
          accepted: false,
          delivered: false,
          turnId: null,
          originTurnId
        })
    },
    unconfirmedAt(turnIds: readonly unknown[]): string[] {
      return [...pendingSteers].flatMap(([id, pending]) =>
        pending.accepted &&
        !pending.delivered &&
        (pending.stopIds?.length ?? 0) > 0 &&
        (turnIds.includes(pending.turnId) ||
          (input.mayStaySilent && turnIds.includes(pending.originTurnId)))
          ? [id]
          : []
      )
    },
    turnCompleted(turnId: unknown) {
      for (const [id, pending] of pendingSteers)
        if (
          pending.turnId === turnId ||
          ((!pending.queued || input.mayStaySilent) &&
            pending.originTurnId === turnId &&
            (pending.stopIds?.length ?? 0) > 0)
        )
          pendingSteers.delete(id)
    },
    stopIntent(stopId: string, replaySeq?: Seq) {
      const unconfirmed: string[] = []
      for (const [id, pending] of pendingSteers) {
        pending.stopIds = [...new Set([...(pending.stopIds ?? []), stopId])]
        if (
          input.mayStaySilent &&
          pending.originTurnId !== null &&
          input.hasCompletedTurn(pending.originTurnId, replaySeq)
        ) {
          if (!pending.delivered) unconfirmed.push(id)
          pendingSteers.delete(id)
        }
      }
      return unconfirmed
    },
    queued(result: Queued) {
      const previous = pendingSteers.get(result.commandId)
      const stopIds = [
        ...new Set([...(previous?.stopIds ?? []), ...(result.stopIds ?? [])])
      ]
      pendingSteers.set(result.commandId, {
        queued: true,
        accepted: previous?.accepted ?? false,
        delivered: previous?.delivered ?? false,
        originTurnId: previous?.originTurnId ?? null,
        turnId: result.turnId ?? (previous?.queued ? previous.turnId : null),
        ...(stopIds.length === 0 ? {} : { stopIds })
      })
      const queued = pendingSteers.get(result.commandId)
      if (queued?.turnId != null && input.hasCompletedTurn(queued.turnId))
        pendingSteers.delete(result.commandId)
    },
    accepted(id: string) {
      const pending = pendingSteers.get(id)
      if (pending !== undefined) {
        pending.queued = true
        pending.accepted = true
      }
    },
    delivered(id: string, turnId?: string) {
      const pending = pendingSteers.get(id)
      if (pending !== undefined) {
        pending.delivered = true
        pending.turnId =
          turnId ??
          pending.turnId ??
          (pending.originTurnId !== null &&
          !input.hasCompletedTurn(pending.originTurnId)
            ? pending.originTurnId
            : null)
        if (pending.turnId !== null && input.hasCompletedTurn(pending.turnId))
          pendingSteers.delete(id)
      }
    },
    decided: (id: string) => {
      pendingSteers.delete(id)
    },
    waitsForStop: (id: string) =>
      [...pendingSteers.values()].some(pending =>
        pending.stopIds?.includes(id)
      ),
    any: () => pendingSteers.size > 0,
    clear: () => {
      pendingSteers.clear()
    }
  }
}
