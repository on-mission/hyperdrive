import { expect, test, vi } from 'vitest'
import { historyBatchThrough } from '../../conversation/history.js'
import { sourceKey } from '../../keeper/record.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { makeEntry, sharedEntries, subscribeEntries } from '../projection.js'
import type { SharedEntry } from '../schema.js'

const event = (id: string) =>
  makeEntry('session', { type: 'text.completed', text: id }, id) as SharedEntry

test('subscriber catches up from an exclusive cursor, then receives live entries once in order', async () => {
  const gate = Promise.withResolvers<void>()
  const seen: string[] = []
  const remove = vi.fn()
  const subscription = subscribeEntries({
    raw: false,
    initial: [event('first'), event('second')],
    after: 'first',
    remove,
    async listener(entry) {
      seen.push(entry.id)
      if (entry.id === 'second') await gate.promise
    }
  })
  subscription.push([event('second'), event('third')])
  await vi.waitFor(() => expect(seen).toEqual(['second']))
  gate.resolve()
  await vi.waitFor(() => expect(seen).toEqual(['second', 'third']))
  subscription.close()
  subscription.close()
  expect(remove).toHaveBeenCalledTimes(1)
})

test('a slow subscriber receives a 10 MB event and 1,000 queued events in order', async () => {
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const onDrop = vi.fn()
  const seen: SharedEntry[] = []
  const large = makeEntry(
    'session',
    {
      type: 'text.completed',
      text: 'a'.repeat(10 * 1024 * 1024)
    },
    'large'
  ) as SharedEntry
  const tail = Array.from({ length: 1_000 }, (_, index) =>
    event(`queued-${index}`)
  )
  const subscription = subscribeEntries({
    raw: false,
    initial: [event('first')],
    after: null,
    onDrop,
    remove() {},
    async listener(entry) {
      seen.push(entry)
      if (entry.id === 'first') {
        started.resolve()
        await gate.promise
      }
      if (entry.id === 'queued-999') finished.resolve()
    }
  })
  try {
    await started.promise
    subscription.push([large, ...tail])
    expect(onDrop).not.toHaveBeenCalled()
    expect(seen.map(entry => entry.id)).toEqual(['first'])
    gate.resolve()
    await finished.promise
    expect(seen.slice(1)).toEqual([large, ...tail])
    expect(onDrop).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
    subscription.close()
  }
})

test('a listener failure drops only that subscription at the last delivered event', async () => {
  const drop = vi.fn()
  const remove = vi.fn()
  const onError = vi.fn()
  const originalError = new Error('Listener failed')
  subscribeEntries({
    raw: false,
    initial: [event('first'), event('second')],
    after: null,
    remove,
    onDrop: drop,
    onError,
    listener(entry) {
      if (entry.id === 'second') throw originalError
    }
  })
  await vi.waitFor(() =>
    expect(drop).toHaveBeenCalledWith({
      reason: 'listener-failed',
      lastEventId: 'first'
    })
  )
  expect(remove).toHaveBeenCalledTimes(1)
  expect(onError.mock.calls[0]?.[0]).toBe(originalError)
})

test('1.15 What read and subscribe show (raw frames within one batch)', () => {
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: 'empty', tools: [] }
  )
  const key = (byteOffset: number, kind: string) =>
    sourceKey({
      anchor: { incarnation, connection: stdio, dir: 'in', seq: 4, byteOffset },
      kind
    })
  const history = {
    definition,
    resume: undefined,
    historyRevision: 1,
    entries: [
      {
        type: 'batch' as const,
        cursor: { entry: 1, eventIndex: null },
        incarnation,
        definition,
        resume: undefined,
        batch: {
          savedSeq: 4,
          activeTurnId: null,
          ends: [],
          resume: undefined,
          display: [
            {
              type: 'event' as const,
              key: key(0, 'first'),
              event: { type: 'notice', message: 'first', at: 4 }
            },
            {
              type: 'event' as const,
              key: key(12, 'second'),
              event: { type: 'notice', message: 'second', at: 4 }
            }
          ],
          raw: [
            {
              type: 'raw' as const,
              key: key(12, 'raw'),
              frame: 'received',
              at: 4
            }
          ]
        }
      }
    ]
  }
  expect(
    sharedEntries(sessionId, history, false).map(entry => entry.type)
  ).toEqual(['notice', 'notice'])
  expect(
    sharedEntries(sessionId, history, true).map(entry => entry.type)
  ).toEqual(['notice', 'raw', 'notice'])
})

test('rejected provider events and saved changes appear as raw even on the default feed', () => {
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const original = { type: 'compaction.started', turnId: null, at: 4 }
  const change = { type: 'notice', message: false, at: 5 }
  const row = { definition, incarnation, resume: undefined }
  const history = {
    definition,
    resume: undefined,
    historyRevision: 2,
    entries: [
      {
        ...row,
        type: 'batch' as const,
        cursor: { entry: 1, eventIndex: null },
        batch: {
          savedSeq: 4,
          activeTurnId: null,
          ends: [],
          resume: undefined,
          display: [
            {
              type: 'event' as const,
              key: sourceKey({
                anchor: {
                  incarnation,
                  connection: stdio,
                  dir: 'in',
                  seq: 4,
                  byteOffset: 0
                },
                kind: original.type
              }),
              event: original
            }
          ],
          raw: []
        }
      },
      {
        ...row,
        type: 'change' as const,
        cursor: { entry: 2, eventIndex: null },
        change
      }
    ]
  }
  const report = vi.fn()
  expect(sharedEntries(sessionId, history, true, undefined, report)).toEqual([
    expect.objectContaining({
      type: 'raw',
      frame: original,
      issue: expect.stringContaining('attemptId')
    }),
    expect.objectContaining({
      type: 'raw',
      frame: change,
      issue: expect.stringContaining('message')
    })
  ])
  expect(report.mock.calls.map(([message]) => message)).toEqual([
    expect.stringMatching(/fake compaction\.started: .*attemptId/),
    expect.stringMatching(/fake notice: .*message/)
  ])
  expect(sharedEntries(sessionId, history, false)).toEqual(
    sharedEntries(sessionId, history, true)
  )
})

test('a fork cutoff inside a batch retains raw frames through the selected event', () => {
  const key = (byteOffset: number, kind: string) =>
    sourceKey({
      anchor: { incarnation, connection: stdio, dir: 'in', seq: 1, byteOffset },
      kind
    })
  const batch = {
    savedSeq: 1,
    activeTurnId: null,
    resume: undefined,
    ends: [],
    display: [
      {
        type: 'event' as const,
        key: key(20, 'turn.completed'),
        event: { type: 'turn.completed', at: 1 }
      },
      {
        type: 'event' as const,
        key: key(30, 'notice'),
        event: { type: 'notice', at: 1 }
      }
    ],
    raw: [10, 20, 30].map(offset => ({
      type: 'raw' as const,
      key: key(offset, 'raw'),
      frame: offset,
      at: 1
    }))
  }
  const seeded = historyBatchThrough(batch, 0)
  expect(seeded.display).toEqual([batch.display[0]])
  expect(seeded.raw.map(row => row.frame)).toEqual([10, 20])
})

test('a duplicate subscription anchor resumes after its last occurrence', async () => {
  const seen = vi.fn()
  const stop = subscribeEntries({
    raw: true,
    initial: [event('same'), event('same')],
    after: 'same',
    listener: seen,
    remove() {}
  })
  try {
    await Promise.resolve()
    expect(seen).not.toHaveBeenCalled()
  } finally {
    stop.close()
  }
})
