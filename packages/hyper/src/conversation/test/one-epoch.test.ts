import { expect, test } from 'vitest'
import type { LogEntry } from '../../events/schema.js'
import { projectHistoryInPages } from '../history.js'
import { summarizeRange } from '../summarize.js'
import { extendTurnIndex } from '../turn-index-cache.js'
import { entry, turns } from './history-fixture.js'
import { fakeHost, name, sessionId } from './turn-index-fake-host.js'

const log = (word: string) =>
  turns(Array.from({ length: 60 }, (_, index) => `${word} ${index}`))

/** Saved rows that change in place after `pages` pages were read. */
const rewrittenAfter = (pages: number) => {
  const before = fakeHost(log('old'))
  const after = fakeHost([
    ...log('new'),
    entry('e90000', { type: 'notice', message: 'appended meanwhile' })
  ])
  after.state.through -= 1
  let taken = 0
  let now = before
  const epoch = () => (now === before ? 'before' : 'after')
  const host = {
    ...before.host,
    historySnapshot: () => ({
      ...now.host.historySnapshot(sessionId),
      epoch: epoch()
    }),
    guardHistoryEpoch: (_id: string, expected: string) => ({
      assertOpen: () => undefined,
      check: () => epoch() === expected,
      close: () => undefined
    }),
    *historyPages(...args: Parameters<typeof before.host.historyPages>) {
      const [view, options] = args
      const end = view.historyRevision
      for (let from = options?.after?.entry ?? 0; from < end; from += 64) {
        if (taken++ === pages) now = after
        yield now.rows.slice(from, Math.min(from + 64, end))
      }
    }
  }
  return { host: host as unknown as typeof before.host, table: before.table }
}

const wordsOf = (entries: readonly LogEntry[]) =>
  new Set(
    entries.flatMap(item =>
      item.type === 'message.user' ? [item.text.split(' ')[0]] : []
    )
  )

test('history rewritten between two pages is read again, never mixed', async () => {
  const { entries } = await projectHistoryInPages(
    rewrittenAfter(1).host,
    sessionId
  )
  expect(wordsOf(entries)).toEqual(new Set(['new']))
  expect(entries).toHaveLength(log('new').length)
})

test('a turn index is rebuilt for rewritten rows, and never saved from two versions', async () => {
  const fresh = rewrittenAfter(0)
  await extendTurnIndex(fresh.host, sessionId, { name, every: 40 })
  // Rewritten while it is built, and after it was saved.
  for (const pages of [1, 4]) {
    const session = rewrittenAfter(pages)
    await extendTurnIndex(session.host, sessionId, { name, every: 40 })
    if (pages === 4) {
      expect(session.table).not.toEqual(fresh.table)
      await projectHistoryInPages(session.host, sessionId)
      await extendTurnIndex(session.host, sessionId, { name, every: 40 })
    }
    expect([...session.table].sort()).toEqual([...fresh.table].sort())
  }
})

test('a summary read through the turn index never mixes rewritten rows', async () => {
  for (const pages of [1, 4, 5]) {
    const { host } = rewrittenAfter(pages)
    let asked = ''
    const result = await summarizeRange(
      {
        ...host,
        sessionSnapshot: () => ({
          idle: true,
          pendingHandoff: null,
          expected: { historyRevision: 0 }
        }),
        forksAsItIs: async () => false,
        cleanupWork: <T>(action: () => Promise<T>) => action(),
        interactiveRequest: () => undefined,
        createSession: async () => ({}),
        deleteScratch: async () => ({ status: 'none' }),
        send: async ({ command }: { command: { text: string } }) => {
          asked = command.text
          throw new Error('asked')
        }
      } as never,
      { sessionId, above: { messageId: 'message-50' } },
      {
        sessionDirectory: () => '/unused',
        scratchTarget: async source => source
      }
    )
    expect(result).toMatchObject({ reason: 'asked' })
    expect(asked).toContain('new 1')
    expect(asked).not.toContain('old')
  }
})
