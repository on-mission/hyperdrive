import { PlanId } from './plan-id.js'
import type { PublicEntry, SharedEntry } from './schema.js'

/**
 * An entry as consumers get it. The store keeps a message's role under
 * `kind`; the public API calls it `role`. A plan saved before plans carried
 * a role gets the one its id was made with.
 */
export const publicEntry = (entry: SharedEntry): PublicEntry => {
  if (entry.type === 'plan') {
    const role = entry.role ?? PlanId.roleOf(entry.planId)
    return role === undefined ? entry : { ...entry, role }
  }
  if (entry.type !== 'message.user' && entry.type !== 'message.queued')
    return entry
  const { kind, ...rest } = entry
  return kind === undefined ? rest : { ...rest, role: kind }
}
