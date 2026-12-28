import type { Goal } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'

/**
 * Grok's goal from a `goal_updated` update, in Hyper's shape. `cleared`
 * when Grok reports the goal cleared; null when the update isn't a goal.
 * Seen in Grok 1.0.116: `active`, `complete` and `cleared`. Its binary also
 * names failed, interrupted and budget limited, where Grok stopped pursuing
 * the goal by itself (`halted`). A word not known here is `halted` only
 * when Grok's phase is `idle`, else `active`.
 */
export const grokGoal = (
  update: Record<string, unknown>
): Goal | 'cleared' | null => {
  const { objective, status, phase } = update
  if (typeof status !== 'string') return null
  if (status === 'cleared') return 'cleared'
  if (typeof objective !== 'string') return null
  const word = status.toLowerCase().replaceAll(/[\s-]/g, '_')
  const unified: Goal['status'] =
    word === 'active' || word === 'paused'
      ? word
      : word === 'complete' || word === 'completed'
        ? 'complete'
        : word === 'failed' ||
            word === 'interrupted' ||
            word === 'budget_limited'
          ? 'halted'
          : phase === 'idle'
            ? 'halted'
            : 'active'
  const count = (key: string) => {
    const field = update[key]
    return typeof field === 'number' && field >= 0 ? field : undefined
  }
  const tokenBudget = count('token_budget')
  const tokensUsed = count('tokens_used')
  const elapsed = count('elapsed_ms')
  return {
    objective,
    status: unified,
    vendorStatus: status,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(elapsed === undefined ? {} : { secondsUsed: elapsed / 1000 }),
    raw: update as JsonValue
  }
}
