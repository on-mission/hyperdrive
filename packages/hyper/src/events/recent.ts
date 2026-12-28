import type { SharedProjectionCheckpoint } from './projection.js'
import type { SharedEntry } from './schema.js'

export type RecentSection = {
  count: number
  position: number
  checkpoint: SharedProjectionCheckpoint
  ids: readonly string[]
}

export const isMessage = (entry: SharedEntry): boolean =>
  entry.type === 'message.user' || entry.type === 'text.completed'

/** Cut a fully projected feed at message boundaries. */
export const recentPart = (
  entries: readonly SharedEntry[],
  count: number,
  direction: { before?: string; after?: string | null }
) => {
  const messages = entries.flatMap((entry, index) =>
    isMessage(entry) ? [index] : []
  )
  const anchor =
    direction.before === undefined && direction.after == null
      ? -1
      : messages.findLastIndex(
          index => entries[index]?.id === (direction.before ?? direction.after)
        )
  if (
    (direction.before !== undefined || typeof direction.after === 'string') &&
    anchor < 0
  )
    return undefined
  let start = 0
  let end = entries.length
  if (direction.after === undefined) {
    const last = direction.before === undefined ? messages.length : anchor
    const first = Math.max(0, last - count)
    start = first === 0 ? 0 : messages[first - 1]! + 1
    if (direction.before !== undefined)
      end = last === 0 ? 0 : messages[last - 1]! + 1
  } else {
    const first = anchor + 1
    start = anchor < 0 ? 0 : messages[anchor]! + 1
    const last = first + count - 1
    if (last < messages.length) end = messages[last]! + 1
  }
  return {
    entries: entries.slice(start, end),
    older: start > 0,
    newer: end < entries.length
  }
}
