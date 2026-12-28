import type { AccountLimitWindow } from '../events/schema.js'

/** Return the last reported percent; a reset time is not a new reading. */
export const windowUsedPercent = (
  window: Pick<AccountLimitWindow, 'usedPercent' | 'resetsAt'>,
  _now: number
): number | null => window.usedPercent

/**
 * Merge a partial vendor push into the last full snapshot, by window
 * name. A window the push names is replaced and its `fetchedAt` becomes
 * `now`. A window the push omits keeps its values and `fetchedAt`. A
 * name that appears only in the push is appended. A later duplicate in
 * the push wins.
 */
export const mergeLimitWindows = (
  previous: readonly AccountLimitWindow[],
  push: readonly AccountLimitWindow[],
  now: number
): AccountLimitWindow[] => {
  const incoming = new Map<string, AccountLimitWindow>()
  for (const window of push) {
    incoming.set(window.name, { ...window, fetchedAt: now })
  }
  const seen = new Set(previous.map(window => window.name))
  const kept = previous.map(window => incoming.get(window.name) ?? window)
  const added = [...incoming.values()].filter(window => !seen.has(window.name))
  return [...kept, ...added]
}
