import type { Failed } from '../failed.js'
import type { LiveAgent } from './live.js'

type Outcome = { result: Failed | null } | { error: unknown }
type Completion = {
  outcome?: Outcome
  waiters: Set<(outcome: Outcome) => void>
}
const completion = new WeakMap<LiveAgent, Completion>()

/** Wake everyone waiting on this agent to check their condition again. */
export const noteProgress = (live: LiveAgent): void => {
  live.progress++
  for (const wake of live.stopWaiters) wake()
}

/**
 * Wait for this agent to make progress past `observed`, or to end. An agent
 * taken off the roster ends once its pump has saved what it already folded.
 */
export const endedOrWait = async (
  live: LiveAgent,
  observed: number,
  signal: AbortSignal
): Promise<Failed | null | 'waiting'> => {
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
  const next = Promise.withResolvers<Failed | null | 'waiting'>()
  const settle = (outcome: Outcome) =>
    'error' in outcome
      ? next.reject(outcome.error)
      : next.resolve(outcome.result)
  const wake = () => next.resolve('waiting')
  const abort = () => next.reject(signal.reason)
  current.waiters.add(settle)
  live.stopWaiters.add(wake)
  signal.addEventListener('abort', abort, { once: true })
  try {
    // The caller samples progress before its durable reads. Check it again
    // after subscribing so a commit during those reads cannot be missed.
    if (signal.aborted) abort()
    else if (current.outcome !== undefined) settle(current.outcome)
    else if (live.progress !== observed) wake()
    return await next.promise
  } finally {
    current.waiters.delete(settle)
    live.stopWaiters.delete(wake)
    signal.removeEventListener('abort', abort)
  }
}
