import { createSharedProjection } from '../events/projection.js'
import {
  isMessage,
  type RecentSection,
  readRecentWindow
} from '../events/recent.js'
import type { SharedEntry } from '../events/schema.js'
import {
  HistoryRewritten,
  type HistorySnapshot,
  wholePages
} from '../host/files/session-history.js'
import type { createKeeperHost } from '../host/host.js'
import { timeSlice } from '../host/time-slice.js'

type Host = ReturnType<typeof createKeeperHost>
type Rows = ReturnType<Host['readHistory']>['entries']
const recentBuildRows = 2048

export const readRecent = async (
  host: Host,
  view: HistorySnapshot,
  count: number,
  direction: { before?: string; after?: string | null },
  nameModel: Parameters<typeof createSharedProjection>[1],
  reportRejectedEvent: Parameters<typeof createSharedProjection>[2],
  report: (message: string) => void,
  sectionSize = 128,
  sectionRows = recentBuildRows,
  persist = true,
  checkpoint: <T>(work: () => T) => T = work => work()
) => {
  const { sessionId } = view
  // A section ends after `sectionSize` messages, or sooner once `sectionRows`
  // rows have passed with a message among them: a session with long turns
  // and few messages still gets a section every few thousand rows, so a page
  // read projects one short span. A section adds at least one message, so
  // every section has its own count.
  const due = (messages: number, rows: number) =>
    messages >= sectionSize || (messages > 0 && rows >= sectionRows)
  const revision = Math.min(view.historyRevision, view.through ?? Infinity)
  const slice = timeSlice(view.beginYield)
  /**
   * The view's rows after `after` through `through`, `sectionSize` at a
   * time, read a page at a time. The event loop gets a turn between chunks,
   * so a long read never holds up the host's other work.
   */
  async function* chunks(after: number | undefined, through: number) {
    for await (const page of wholePages(
      host.historyPages(
        { ...view, through },
        {
          raw: false,
          parts: true,
          ...(after === undefined
            ? {}
            : { after: { entry: after, eventIndex: null } })
        }
      ),
      slice
    ))
      for (let index = 0; index < page.length; index += sectionSize) {
        yield {
          entries: page.slice(index, index + sectionSize),
          historyRevision: view.historyRevision,
          definition: view.definition,
          resume: view.resume
        }
        await slice()
      }
  }
  /** Projects a whole chunk, handing the loop back between its rows. */
  const projectRows = async (
    projection: ReturnType<typeof createSharedProjection>,
    chunk: Parameters<typeof projection>[0]
  ) => {
    const entries: SharedEntry[] = []
    for (const entry of projection.iterate(chunk, false))
      if (entry === undefined) await slice()
      else entries.push(entry)
    return entries
  }
  /** Never saves what an older version of the history projected to. */
  const assertCurrent = () => {
    if (host.historyEpoch(sessionId) !== view.epoch)
      throw new HistoryRewritten(sessionId)
  }
  const damaged = (rows: Rows, entries: readonly SharedEntry[]) =>
    rows.some(row => (row.decodeIssues?.length ?? 0) > 0) ||
    entries.some(entry => entry.type === 'raw' && entry.issue !== undefined)

  const saved = checkpoint(() =>
    host.withRecent(sessionId, store =>
      store.recentAllowed()
        ? { latest: store.recentSection(Number.MAX_SAFE_INTEGER, 'before') }
        : undefined
    )
  )
  if (saved === undefined) return undefined
  const latest =
    saved.latest !== undefined && saved.latest.position <= revision
      ? saved.latest
      : undefined
  // A cold long scan is served by the streaming fallback while the message
  // index prepares. Keep the legacy cache for short builds and warm reads.
  if (revision - (latest?.position ?? 0) > recentBuildRows) return undefined
  const reset = latest === undefined
  const project = createSharedProjection(
    sessionId,
    nameModel,
    reportRejectedEvent,
    undefined,
    latest?.checkpoint
  )
  const sections: RecentSection[] = []
  let total = latest?.count ?? 0
  let ids: string[] = []
  let rowsSince = 0
  let open = false
  for await (const chunk of chunks(latest?.position, revision)) {
    const rows = chunk.entries
    const entries = await projectRows(project, chunk)
    if (damaged(rows, entries) || project.hasPendingIssue()) return undefined
    open ||= entries.length > 0
    ids.push(...entries.filter(isMessage).map(entry => entry.id))
    rowsSince += rows.length
    if (due(ids.length, rowsSince) && !project.hasPending()) {
      const anchor = entries.at(-1)
      const checkpoint = persist
        ? project.checkpoint()
        : anchor === undefined
          ? undefined
          : project.readerCheckpoint(anchor)
      if (checkpoint === undefined) return undefined
      total += ids.length
      sections.push({
        count: total,
        position: rows.at(-1)!.cursor.entry,
        checkpoint,
        ids
      })
      ids = []
      rowsSince = 0
      open = false
    }
  }
  total += ids.length
  if (persist) {
    assertCurrent()
    try {
      host.withRecent(sessionId, store => store.saveRecent(sections, reset))
    } catch (error) {
      report(`Could not save recent reader states: ${String(error)}`)
      return undefined
    }
  }
  const lookup = (value: string) => {
    const current = ids.findLastIndex(item => item === value)
    if (current >= 0) return total - ids.length + current + 1
    for (const section of sections) {
      const index = section.ids.lastIndexOf(value)
      if (index >= 0) return section.count - section.ids.length + index + 1
    }
    if (reset && !persist) return undefined
    const number = checkpoint(() =>
      host.withRecent(sessionId, store => store.recentNumber(value))
    )
    return number !== undefined && number <= total ? number : undefined
  }
  const anchorId = direction.before ?? direction.after ?? null
  const anchor = anchorId === null ? 0 : lookup(anchorId)
  if (anchor === undefined) return undefined
  const before = direction.before !== undefined
  const tail = direction.before === undefined && direction.after === undefined
  const start = tail
    ? Math.max(0, total - count)
    : before
      ? Math.max(0, anchor - 1 - count)
      : anchor
  const end = tail
    ? undefined
    : before
      ? anchor
      : anchor + count < total
        ? anchor + count
        : undefined
  const { first, last } = checkpoint(() =>
    host.withRecent(sessionId, store => {
      const first =
        start === 0
          ? undefined
          : (sections.findLast(section => section.count < start) ??
            (reset && !persist
              ? undefined
              : store.recentSection(start, 'before')))
      const last =
        end === undefined
          ? undefined
          : ((reset && !persist
              ? undefined
              : store.recentSection(end, 'after')) ??
            sections.find(section => section.count > end))
      return {
        first:
          first !== undefined && first.position <= revision ? first : undefined,
        last: last !== undefined && last.position <= revision ? last : undefined
      }
    })
  )
  const through = last?.position ?? revision
  // A span longer than `sectionRows`, saved by an older reader, gains the
  // sections it lacks as it is projected, so the next page read is short.
  const refine = persist && through - (first?.position ?? 0) > sectionRows
  const refined: RecentSection[] = []
  let canSave = false
  let firstWalk = true
  const part = await readRecentWindow<SharedEntry>(
    count,
    direction,
    async consume => {
      const portionProject = createSharedProjection(
        sessionId,
        nameModel,
        reportRejectedEvent,
        undefined,
        first?.checkpoint
      )
      const refineThisWalk = firstWalk && refine
      firstWalk = false
      let numbered = first?.count ?? 0
      let pending: string[] = []
      let pendingRows = 0
      for await (const chunk of chunks(first?.position, through)) {
        const rows = chunk.entries
        const projected = await projectRows(portionProject, chunk)
        if (damaged(rows, projected)) return false
        for (const entry of projected) if (!consume(entry)) return true
        if (!refineThisWalk) continue
        pending.push(...projected.filter(isMessage).map(entry => entry.id))
        pendingRows += rows.length
        if (due(pending.length, pendingRows) && !portionProject.hasPending()) {
          numbered += pending.length
          refined.push({
            count: numbered,
            position: rows.at(-1)!.cursor.entry,
            checkpoint: portionProject.checkpoint(),
            ids: pending
          })
          pending = []
          pendingRows = 0
        }
      }
      if (refineThisWalk) canSave = !portionProject.hasPendingIssue()
      return true
    }
  )
  if (canSave && refined.length > 0) {
    assertCurrent()
    try {
      host.withRecent(sessionId, store => store.saveRecent(refined, false))
    } catch (error) {
      report(`Could not save recent reader states: ${String(error)}`)
    }
  }
  if (part === undefined) return undefined
  return {
    entries: part.entries,
    older: part.older || (first?.count ?? 0) > 0,
    newer: part.newer || (last !== undefined && (last.count < total || open))
  }
}
