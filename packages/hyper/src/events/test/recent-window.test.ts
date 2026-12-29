import { expect, test } from 'vitest'
import { makeEntry } from '../projection.js'
import { readRecentWindow, recentPart } from '../recent.js'
import { sharedEntrySchema } from '../schema.js'

test('a streaming window matches the array cut for all positions and counts', async () => {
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
          const actual = await readRecentWindow(
            count,
            direction,
            async consume => {
              for (const entry of feed) if (!consume(entry)) break
              return true
            }
          )
          expect(actual).toEqual(recentPart(feed, count, direction))
        }
      }
    }
  }
})

test('a before window stops the payload walk before an excluded suffix', async () => {
  const saved = sharedEntrySchema.parse(
    makeEntry(
      's',
      {
        type: 'message.user',
        text: 'keep',
        steer: false
      },
      'included'
    )
  )
  const anchor = { ...saved, id: 'anchor' }
  const excluded = sharedEntrySchema.parse(
    makeEntry(
      's',
      {
        type: 'notice',
        message: 'x'.repeat(1024 * 1024)
      },
      'excluded'
    )
  )
  const walked: number[] = []
  const part = await readRecentWindow(
    1,
    { before: anchor.id },
    async consume => {
      let count = 0
      for (const entry of [
        saved,
        anchor,
        ...(Array(64).fill(excluded) as (typeof excluded)[])
      ]) {
        count++
        if (!consume(entry)) break
      }
      walked.push(count)
      return true
    }
  )
  expect(walked).toEqual([66, 1])
  expect(part).toEqual({ entries: [saved], older: false, newer: true })
})
