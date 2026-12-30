import type { SharedProjectionCheckpoint } from './projection.js'
import type { PublicEntry, SharedEntry } from './schema.js'

export type RecentSection = {
  count: number
  position: number
  checkpoint: SharedProjectionCheckpoint
  ids: readonly string[]
}

export const isMessage = (entry: Pick<SharedEntry, 'type'>): boolean =>
  entry.type === 'message.user' || entry.type === 'text.completed'

/** Cut a fully projected feed at message boundaries. */
export const recentPart = <Entry extends SharedEntry | PublicEntry>(
  entries: readonly Entry[],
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

/** Tail/forward window. The count bounds messages, including their intervening
 * entries, and a tail retains its trailing gap. It does not bound bytes. */
export const recentWindow = <Entry extends SharedEntry>(
  count: number,
  direction: { after?: string | null }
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
  return {
    push(entry: Entry): boolean {
      if (isMessage(entry)) {
        open.push(entry)
        blocks.set(messages++, open)
        if (blocks.size > count) blocks.delete(messages - count - 1)
        open = []
      } else open.push(entry)
      return true
    },
    finish() {
      return {
        entries: [...blocks.values(), open].flat(),
        older: messages > count,
        newer: false
      }
    }
  }
}

/**
 * Keep the same cut as recentPart over a restartable filtered feed. For
 * before, find the last occurrence using only message positions. The second
 * walk keeps precisely the chosen payload and stops before the anchor.
 * Both walks still need the projection's approval hold state.
 */
export const readRecentWindow = async <Entry extends SharedEntry>(
  count: number,
  direction: { before?: string; after?: string | null },
  walk: (consume: (entry: Entry) => boolean) => Promise<boolean>
) => {
  if (direction.before === undefined) {
    const window = recentWindow<Entry>(count, direction)
    const readable = await walk(entry => {
      window.push(entry)
      return true
    })
    return readable ? window.finish() : undefined
  }

  const positions = new Map<number, number>()
  let position = 0
  let messages = 0
  let bounds: { start: number; end: number } | undefined
  const readable = await walk(entry => {
    position++
    if (!isMessage(entry)) return true
    if (entry.id === direction.before)
      bounds = {
        start: positions.get(messages - count - 1) ?? 0,
        end: positions.get(messages - 1) ?? 0
      }
    positions.set(messages++, position)
    positions.delete(messages - count - 2)
    return true
  })
  if (!readable || bounds === undefined) return undefined
  const { start, end } = bounds
  const entries: Entry[] = []
  position = 0
  if (
    end > start &&
    !(await walk(entry => {
      if (++position > start) entries.push(entry)
      return position < end
    }))
  )
    return undefined
  return { entries, older: start > 0, newer: true }
}
