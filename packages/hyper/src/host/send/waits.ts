import type { SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { LiveAgent } from '../agent/live.js'
import type { Roster } from '../roster.js'

/** Wait for work already handed to an agent. */
export const createWaits = ({ roster }: { roster: Roster<LiveAgent> }) => {
  function stopBarrier(
    sessionId: SessionId,
    stopId: string
  ): (turnId: string | null) => Promise<void> {
    const live = roster.get(sessionId)
    if (live === undefined) return async () => undefined
    return async turnId => {
      while (
        live.ready &&
        ((turnId !== null && !live.store.hasCompletedTurn(turnId)) ||
          live.steers.waitsForStop(stopId))
      ) {
        const changed = Promise.withResolvers<void>()
        const wake = () => changed.resolve()
        live.stopWaiters.add(wake)
        try {
          await Promise.race([changed.promise, live.result])
        } finally {
          live.stopWaiters.delete(wake)
        }
      }
    }
  }

  async function waitForPendingPrompt(
    sessionId: SessionId,
    cancelled?: Promise<void>
  ): Promise<void> {
    const live = roster.get(sessionId)
    if (live === undefined) return
    while (true) {
      const first = live.prompts.first()
      if (first === undefined) return
      const ended = await Promise.race([
        first.then(() => false),
        live.result.then(() => true),
        ...(cancelled === undefined ? [] : [cancelled.then(() => true)])
      ])
      if (ended || !live.ready) return
    }
  }

  async function waitForHostTools(sessionId: SessionId) {
    const live = roster.get(sessionId)
    if (live === undefined || !live.ready) return
    for (;;) {
      const wake = Promise.withResolvers<void>()
      live.hostToolsWaiters.add(wake.resolve)
      try {
        const pending = (await live.store.ledger.commands()).some(
          entry =>
            entry.command.type === 'set-host-tools' &&
            entry.result?.hostTools === undefined &&
            entry.result?.refused === undefined
        )
        if (!pending) return
        const result = await Promise.race([
          wake.promise.then(() => 'wake' as const),
          live.result.then(() => 'ended' as const)
        ])
        if (result === 'ended')
          throw new HyperFailure(
            'provider-unavailable',
            'The agent exited while settling a tool change.',
            { sessionId }
          )
      } finally {
        live.hostToolsWaiters.delete(wake.resolve)
      }
    }
  }

  return { stopBarrier, waitForPendingPrompt, waitForHostTools }
}
