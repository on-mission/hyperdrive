import { createSharedProjection } from '../events/projection.js'
import { readRecentWindow } from '../events/recent.js'
import type { SharedEntry } from '../events/schema.js'
import {
  type HistorySnapshot,
  wholePages
} from '../host/files/session-history.js'
import type { createKeeperHost } from '../host/host.js'
import { foregroundRead } from '../host/time-slice.js'

type Host = ReturnType<typeof createKeeperHost>
const recentRows = 2048

/**
 * One message window of a short session, folded from its first row without
 * decoding raw payloads. Undefined for a longer session, for a damaged row and
 * for an unknown message id: the whole walk answers those.
 */
export const readRecent = async (
  host: Pick<Host, 'historyPages'>,
  view: HistorySnapshot,
  count: number,
  direction: { before?: string; after?: string | null },
  nameModel: Parameters<typeof createSharedProjection>[1],
  reportRejectedEvent: Parameters<typeof createSharedProjection>[2]
) => {
  if (Math.min(view.historyRevision, view.through ?? Infinity) > recentRows)
    return undefined
  const { slice } = view.reading ?? foregroundRead()
  return readRecentWindow<SharedEntry>(count, direction, async consume => {
    const project = createSharedProjection(
      view.sessionId,
      nameModel,
      reportRejectedEvent
    )
    for await (const rows of wholePages(
      host.historyPages(view, { raw: false, parts: true }),
      slice
    )) {
      const history = {
        entries: rows,
        historyRevision: view.historyRevision,
        definition: view.definition,
        resume: view.resume
      }
      const entries: SharedEntry[] = []
      for (const entry of project.iterate(history, false))
        if (entry === undefined) await slice()
        else entries.push(entry)
      if (
        rows.some(row => (row.decodeIssues?.length ?? 0) > 0) ||
        entries.some(
          entry => entry.type === 'raw' && entry.issue !== undefined
        ) ||
        project.hasPendingIssue()
      )
        return false
      for (const entry of entries) if (!consume(entry)) return true
      await slice()
    }
    return true
  })
}
