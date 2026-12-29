import { expect, test } from 'vitest'
import { makeEntry } from '../projection.js'
import { recentPart, recentWindow } from '../recent.js'
import { sharedEntrySchema } from '../schema.js'

test('a streaming window matches the array cut for all positions and counts', () => {
  const entries = Array.from({ length: 48 }, (_, offset) =>
    offset % 3 === 1
      ? makeEntry(
          'session',
          {
            type: 'message.user',
            text: 'message',
            steer: false
          },
          `message-${offset % 7}`,
          1
        )
      : makeEntry(
          'session',
          { type: 'notice', message: 'between' },
          `notice-${offset}`,
          1
        )
  ).map(entry => sharedEntrySchema.parse(entry))
  for (const feed of [[], entries.slice(0, 1), entries, entries.slice(0, -1)]) {
    for (const count of [1, 2, 8, 100]) {
      for (const anchor of [
        'missing',
        ...new Set(feed.map(entry => entry.id))
      ]) {
        for (const direction of [
          {},
          { after: null },
          { before: anchor },
          { after: anchor }
        ]) {
          const window = recentWindow(count, direction)
          for (const entry of feed) window.push(entry)
          expect(window.finish()).toEqual(recentPart(feed, count, direction))
        }
      }
    }
  }
})
