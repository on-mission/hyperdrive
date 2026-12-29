import type { PublicEntry, SharedEntry } from './schema.js'

/**
 * An entry as consumers get it. The store keeps a message's role under
 * `kind`; the public API calls it `role`.
 */
export const publicEntry = (entry: SharedEntry): PublicEntry => {
  if (entry.type !== 'message.user' && entry.type !== 'message.queued')
    return entry
  const { kind, ...rest } = entry
  return kind === undefined ? rest : { ...rest, role: kind }
}
