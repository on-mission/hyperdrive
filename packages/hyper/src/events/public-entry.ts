import { PlanId } from './plan-id.js'
import type { PublicEntry, SharedEntry } from './schema.js'

/** A summary's stored direction, as the public API says it. */
export const summarySide = (direction: 'up' | 'down'): 'above' | 'below' =>
  direction === 'up' ? 'above' : 'below'

/**
 * An entry as consumers get it. The store keeps a message's role under
 * `kind`; the public API calls it `role`. The store writes a summary's
 * direction as `up` or `down`; the public API says `above` or `below`. A plan saved before plans carried
 * a role gets the one its id was made with.
 */
export const publicEntry = (entry: SharedEntry): PublicEntry => {
  if (entry.type === 'plan') {
    const role = entry.role ?? PlanId.roleOf(entry.planId)
    return role === undefined ? entry : { ...entry, role }
  }
  if (entry.type === 'session.compacted')
    return { ...entry, direction: summarySide(entry.direction) }
  if (entry.type !== 'message.user' && entry.type !== 'message.queued')
    return entry
  const { kind, ...rest } = entry
  return kind === undefined ? rest : { ...rest, role: kind }
}
