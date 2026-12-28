import type { Goal } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'

/**
 * Codex's `ThreadGoal` in Hyper's shape. Null when it isn't one. Every
 * status word Codex has beyond active, paused and complete (`blocked`,
 * `usageLimited`, `budgetLimited`) is one where it stopped pursuing the goal
 * by itself, so each is `halted`; `vendorStatus` keeps Codex's word.
 */
export const codexGoal = (value: unknown): Goal | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return null
  const goal = value as Record<string, unknown>
  const { objective, status } = goal
  if (typeof objective !== 'string' || typeof status !== 'string') return null
  const count = (key: string) => {
    const field = goal[key]
    return typeof field === 'number' && field >= 0 ? field : undefined
  }
  const tokenBudget = count('tokenBudget')
  const tokensUsed = count('tokensUsed')
  const secondsUsed = count('timeUsedSeconds')
  return {
    objective,
    status:
      status === 'active' || status === 'paused' || status === 'complete'
        ? status
        : 'halted',
    vendorStatus: status,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(secondsUsed === undefined ? {} : { secondsUsed }),
    raw: value as JsonValue
  }
}
