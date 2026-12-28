import { expect } from 'vitest'
import { createSharedProjection, sharedEntries } from '../projection.js'
import { isMessage, recentPart } from '../recent.js'

type History = Parameters<typeof sharedEntries>[1]

/** Exercise page cuts using states saved only between complete history rows. */
export const compareRecentParts = (sessionId: string, history: History) => {
  const full = sharedEntries(sessionId, history, false)
  const project = createSharedProjection(sessionId)
  const checkpoints = [{ row: 0, count: 0, state: project.checkpoint() }]
  const emitted: typeof full = []
  for (const [index, row] of history.entries.entries()) {
    emitted.push(...project({ ...history, entries: [row] }, false))
    checkpoints.push({
      row: index + 1,
      count: emitted.length,
      state: project.checkpoint()
    })
  }
  expect(emitted).toEqual(full)
  for (const size of [1, 7, 200, 5000]) {
    let before = full.length
    const parts: (typeof full)[] = []
    while (before > 0) {
      const start = Math.max(0, before - size)
      const checkpoint = checkpoints.findLast(item => item.count <= start)!
      const resumed = createSharedProjection(
        sessionId,
        undefined,
        undefined,
        undefined,
        checkpoint.state
      )
      const tail = resumed(
        { ...history, entries: history.entries.slice(checkpoint.row) },
        false
      )
      parts.unshift(
        tail.slice(start - checkpoint.count, before - checkpoint.count)
      )
      before = start
    }
    expect(parts.flat(), `page size ${size}`).toEqual(full)
  }
  const messages = full.flatMap((entry, index) =>
    entry.type === 'message.user' || entry.type === 'text.completed'
      ? [index]
      : []
  )
  for (const size of [1, 7, 200, 5000]) {
    let end = messages.length
    let endEntry = full.length
    const parts: (typeof full)[] = []
    while (end > 0) {
      const start = Math.max(0, end - size)
      const startEntry = start === 0 ? 0 : messages[start - 1]! + 1
      const checkpoint = checkpoints.findLast(item => item.count <= startEntry)!
      const resumed = createSharedProjection(
        sessionId,
        undefined,
        undefined,
        undefined,
        checkpoint.state
      )
      const tail = resumed(
        { ...history, entries: history.entries.slice(checkpoint.row) },
        false
      )
      parts.unshift(
        tail.slice(startEntry - checkpoint.count, endEntry - checkpoint.count)
      )
      endEntry = startEntry
      end = start
    }
    if (messages.length === 0) parts.push(full)
    expect(parts.flat(), `message page size ${size}`).toEqual(full)
    const pages: (typeof full)[] = []
    let part = recentPart(full, size, {})!
    pages.unshift([...part.entries])
    while (part.older) {
      const first = part.entries.find(isMessage)
      if (first === undefined)
        throw Error('A part with older messages has no first message')
      part = recentPart(full, size, { before: first.id })!
      pages.unshift([...part.entries])
    }
    expect(pages.flat(), `message cuts ${size}`).toEqual(full)
  }
  for (const index of messages) {
    const message = full[index]!
    const older = recentPart(full, 6, { before: message.id })!
    const previous = older.entries.findLast(isMessage)
    const newer = recentPart(full, 7, { after: previous?.id ?? null })!
    expect(newer.entries.some(entry => entry.id === message.id)).toBe(true)
  }
}
