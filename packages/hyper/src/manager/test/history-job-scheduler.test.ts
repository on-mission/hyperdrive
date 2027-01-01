import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { sessionId } from '../../test/fake-keeper.js'
import { createHistoryJobScheduler } from '../history-job-scheduler.js'

test('closing wakes a serialized job waiting on a foreground scope', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  const release = jobs.foreground(sessionId)
  const work = jobs.serial(sessionId, () => jobs.waitUntilIdle(sessionId))
  const queuedWork = vi.fn(async () => {})
  const queued = jobs.serial(sessionId, queuedWork)
  const results = Promise.allSettled([work, queued])
  let finished = false
  const closing = jobs.close().then(() => {
    finished = true
  })
  try {
    await setImmediate()
    expect(finished).toBe(true)
    expect(await results).toEqual([
      { status: 'rejected', reason: expect.any(Error) },
      { status: 'rejected', reason: expect.any(Error) }
    ])
    expect(queuedWork).not.toHaveBeenCalled()
    expect(() => jobs.check(sessionId)).toThrow('scheduler is closed')
    await expect(jobs.waitUntilIdle(sessionId)).rejects.toThrow(
      'scheduler is closed'
    )
    await expect(jobs.serial(sessionId, queuedWork)).rejects.toThrow(
      'scheduler is closed'
    )
    expect(queuedWork).not.toHaveBeenCalled()
  } finally {
    release()
    await closing
  }
})

test('a job finishing during shutdown cannot arm an idle timer', async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<'idle'>()
  const run = vi.fn(() => {
    started.resolve()
    return finish.promise
  })
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run,
    report: vi.fn()
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    jobs.committed(sessionId)
    await started.promise
    const closing = jobs.close()
    finish.resolve('idle')
    await closing
    expect(vi.getTimerCount()).toBe(0)
    expect(run).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

test('continuing work goes behind another session already waiting', async () => {
  const other = 'other' as SessionId
  const visits: SessionId[] = []
  const batch = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<void>()
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    report: vi.fn(),
    async run(id) {
      visits.push(id)
      if (visits.length === 1) {
        batch.resolve()
        await release.promise
        return 'again'
      }
      if (visits.length === 3) complete.resolve()
      return undefined
    }
  })
  try {
    jobs.request(sessionId)
    await batch.promise
    jobs.request(other)
    release.resolve()
    await complete.promise
    expect(visits).toEqual([sessionId, other, sessionId])
  } finally {
    release.resolve()
    await jobs.close()
  }
})

test('a preferred session that is always ready again leaves turns for the others', async () => {
  const busy = 'busy' as SessionId
  let preferredRuns = 0
  const turns: { after: number; ownTurn: boolean }[] = []
  const done = Promise.withResolvers<void>()
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    prefer: id => id === busy,
    async run(id, _priority, ownTurn) {
      if (id === busy) {
        preferredRuns++
        // Another commit arrived while this job ran.
        jobs.request(busy)
        return
      }
      turns.push({ after: preferredRuns, ownTurn })
      if (turns.length === 3) done.resolve()
      return 'again'
    },
    report: vi.fn()
  })
  try {
    jobs.request(busy)
    jobs.request(sessionId)
    await done.promise
    expect(turns).toEqual([
      { after: 8, ownTurn: true },
      { after: 16, ownTurn: true },
      { after: 24, ownTurn: true }
    ])
  } finally {
    await jobs.close()
  }
})

test('a rest ends as soon as another job is requested, so queued work is not delayed', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  const resting = jobs.rest(60_000)
  const started = performance.now()
  jobs.request('other-session' as SessionId)
  await resting
  expect(performance.now() - started).toBeLessThan(1_000)
  await jobs.close()
})

test('a rest is only taken when no other job is queued', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  const mine = sessionId
  const other = 'queued-session' as SessionId
  expect(jobs.isAlone(mine)).toBe(true)
  jobs.request(other)
  expect(jobs.isAlone(mine)).toBe(false)
  await jobs.close()

  // Its own request does not count against its rest.
  const alone = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  alone.request(mine)
  expect(alone.isAlone(mine)).toBe(true)
  await alone.close()
})

test('a rest that starts after close takes no timer', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  await jobs.close()
  const started = performance.now()
  await jobs.rest(60_000)
  expect(performance.now() - started).toBeLessThan(1_000)
})

test('closing wakes a rest that is in progress', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  const resting = jobs.rest(60_000)
  const started = performance.now()
  await jobs.close()
  await resting
  expect(performance.now() - started).toBeLessThan(1_000)
})
