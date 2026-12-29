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

/** Keep the same window as recentPart while consuming a filtered feed once. */
export const recentWindow = <Entry extends SharedEntry>(
  count: number,
  direction: { before?: string; after?: string | null }
) => {
  if (direction.after !== undefined) {
    let found = direction.after === null
    let newer = false
    let messages = 0
    let entries: Entry[] = []
    return {
      push(entry: Entry): boolean {
        if (isMessage(entry) && entry.id === direction.after) {
          found = true
          newer = false
          messages = 0
          entries = []
        } else if (found) {
          if (messages < count) {
            entries.push(entry)
            if (isMessage(entry)) messages++
            return true
          }
          newer = true
        }
        return false
      },
      finish: () =>
        found ? { entries, older: direction.after !== null, newer } : undefined
    }
  }

  // Each closed block ends at a message. The next block owns the gap after
  // that message. Dropping the oldest block also drops its payload promptly.
  const blocks = new Map<number, Entry[]>()
  let messages = 0
  let open: Entry[] = []
  let before: { blocks: Entry[][]; older: boolean } | undefined
  return {
    push(entry: Entry): boolean {
      if (isMessage(entry)) {
        if (entry.id === direction.before)
          before = { blocks: [...blocks.values()], older: messages > count }
        open.push(entry)
        blocks.set(messages++, open)
        if (blocks.size > count) blocks.delete(messages - count - 1)
        open = []
      } else open.push(entry)
      return true
    },
    finish() {
      if (direction.before !== undefined)
        return before === undefined
          ? undefined
          : { entries: before.blocks.flat(), older: before.older, newer: true }
      return {
        entries: [...blocks.values(), open].flat(),
        older: messages > count,
        newer: false
      }
    }
  }
}
