import { projectHistory } from '../conversation/history.js'
import type { createKeeperHost } from '../host/host.js'
import { eventId } from './projection.js'

type Host = ReturnType<typeof createKeeperHost>
type History = ReturnType<Host['readHistory']>

/** A saved entry that cannot be suppressed or held by the feed projector. */
export const recentEntryId = (
  sessionId: string,
  history: History
): string | null => {
  for (let i = history.entries.length - 1; i >= 0; i--) {
    const row = history.entries[i]!
    if (row.type === 'batch' && row.batch.raw.length > 0)
      return eventId(`${row.incarnation}/raw/${row.batch.raw.at(-1)!.key}`)
    const entries = projectHistory(sessionId, {
      ...history,
      entries: [row]
    }).entries
    for (let j = entries.length - 1; j >= 0; j--) {
      const entry = entries[j]!
      switch (entry.type) {
        case 'raw':
        case 'notice':
        case 'error':
        case 'usage':
        case 'session.selection':
        case 'message.user':
        case 'text.delta':
        case 'text.completed':
        case 'reasoning.delta':
        case 'reasoning.completed':
        case 'tool.started':
        case 'tool.output':
        case 'helper.started':
        case 'helper.completed':
        case 'turn.started':
        case 'turn.completed':
          return entry.id
      }
    }
  }
  return null
}
