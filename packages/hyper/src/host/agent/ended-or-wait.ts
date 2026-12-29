import type { Failed } from '../failed.js'
import type { Roster, Slot } from '../roster.js'
import type { LiveAgent } from './live.js'

type Outcome = { result: Failed | null } | { error: unknown }
type Completion = {
  outcome?: Outcome
  waiters: Set<(outcome: Outcome) => void>
}
const completion = new WeakMap<LiveAgent, Completion>()

/** Wait for the durable state to change, or for this agent to leave the roster. */
export const endedOrWait = async (
  live: LiveAgent,
  observed: number,
  roster: Roster<LiveAgent>,
  signal: AbortSignal,
  slot: Slot = 'active'
): Promise<Failed | null | 'waiting' | 'removed'> => {
  const id = live.store.definition.sessionId
  let current = completion.get(live)
  if (current === undefined) {
    const entry: Completion = { waiters: new Set() }
    const finish = (outcome: Outcome) => {
      entry.outcome = outcome
      for (const settle of entry.waiters) settle(outcome)
    }
    void live.result.then(
      result => finish({ result }),
      error => finish({ error })
    )
    current = entry
    completion.set(live, current)
  }
  const next = Promise.withResolvers<Failed | null | 'waiting' | 'removed'>()
  const settle = (outcome: Outcome) =>
    'error' in outcome
      ? next.reject(outcome.error)
      : next.resolve(outcome.result)
  const wake = () =>
    next.resolve(roster.get(id, slot) === live ? 'waiting' : 'removed')
  const abort = () => next.reject(signal.reason)
  current.waiters.add(settle)
  live.stopWaiters.add(wake)
  const unwatch = roster.watch(id, wake)
  signal.addEventListener('abort', abort, { once: true })
  try {
    // The caller samples progress before its durable reads. Check it again
    // after subscribing so a commit during those reads cannot be missed.
    if (signal.aborted) abort()
    else if (current.outcome !== undefined) settle(current.outcome)
    else if (live.progress !== observed || roster.get(id, slot) !== live) wake()
    return await next.promise
  } finally {
    current.waiters.delete(settle)
    live.stopWaiters.delete(wake)
    unwatch()
    signal.removeEventListener('abort', abort)
  }
}
