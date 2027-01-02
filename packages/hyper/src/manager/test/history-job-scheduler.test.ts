import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { sessionId } from '../../test/fake-keeper.js'
import {
  abandonedHistoryJob,
  createHistoryJobScheduler
} from '../history-job-scheduler.js'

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

// Waits until the condition holds, letting the scheduler run.
const until = async (condition: () => boolean) => {
  // Timers fire only in real time, so wait on them, not just on turns.
  for (let i = 0; i < 2_000 && !condition(); i++)
    await new Promise(resolve => setTimeout(resolve, 1))
  expect(condition()).toBe(true)
}

test('a rest frees the slot, so another session runs meanwhile', async () => {
  const log: string[] = []
  const other = 'other-session' as SessionId
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      log.push(`start ${id}`)
      if (id === sessionId) {
        await jobs.yieldSlot(id, 60_000)
        log.push(`resumed ${id}`)
      } else log.push(`ran ${id}`)
    },
    report: vi.fn()
  })
  jobs.request(sessionId)
  await until(() => log.includes(`start ${sessionId}`))
  jobs.request(other)
  await until(() => log.includes(`ran ${other}`))
  expect(log).not.toContain(`resumed ${sessionId}`)
  await jobs.close()
})

test('a resumed job keeps its state and is not run again', async () => {
  const run = vi.fn(async (id: SessionId) => {})
  const state = { folds: 0 }
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      run(id)
      state.folds++
      await jobs.yieldSlot(id, 5)
      state.folds++
    },
    report: vi.fn()
  })
  jobs.request(sessionId)
  await until(() => state.folds === 2)
  expect(run).toHaveBeenCalledTimes(1)
  await jobs.close()
})
test('the same session cannot start again while its job rests', async () => {
  const run = vi.fn(async (id: SessionId) => {
    await jobs.yieldSlot(id, 60_000)
  })
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run,
    report: vi.fn()
  })
  jobs.request(sessionId)
  await until(() => run.mock.calls.length === 1)
  jobs.request(sessionId)
  for (let i = 0; i < 20; i++) await setImmediate()
  expect(run).toHaveBeenCalledTimes(1)
  await jobs.close()
})

test('a resume waits for foreground admission to end', async () => {
  const log: string[] = []
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      await jobs.yieldSlot(id, 5)
      log.push('resumed')
    },
    report: vi.fn()
  })
  const admitted = jobs.foregroundAdmission()
  jobs.request(sessionId)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(log).toEqual([])
  admitted()
  await until(() => log.length === 1)
  await jobs.close()
})
test('a read queued behind a resting job waits only until the job is woken', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      await jobs.yieldSlot(id, 60_000)
      jobs.check(id)
    },
    report: vi.fn()
  })
  jobs.request(sessionId)
  await until(() => jobs.isRunning(sessionId))
  const started = performance.now()
  const done = jobs.foreground(sessionId)
  const read = jobs.serial(sessionId, async () => 'read')
  await expect(read).resolves.toBe('read')
  expect(performance.now() - started).toBeLessThan(1_000)
  done()
  await jobs.close()
})

test('forgetting a session abandons its resting job without a report', async () => {
  const report = vi.fn()
  let caught: unknown
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      try {
        await jobs.yieldSlot(id, 60_000)
      } catch (error) {
        caught = error
        throw error
      }
    },
    report
  })
  jobs.request(sessionId)
  await until(() => jobs.isRunning(sessionId))
  jobs.forget(sessionId)
  await until(() => caught === abandonedHistoryJob)
  expect(report).not.toHaveBeenCalled()
  await jobs.close()
})

test('closing settles a resume that waits for the slot', async () => {
  const log: string[] = []
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      await jobs.yieldSlot(id, 5)
      log.push('resumed')
    },
    report: vi.fn()
  })
  const admitted = jobs.foregroundAdmission()
  jobs.request(sessionId)
  await new Promise(resolve => setTimeout(resolve, 50))
  await jobs.close()
  expect(log).toEqual(['resumed'])
  admitted()
})
test('at most one job runs at a time while jobs rest and resume', async () => {
  const other = 'other-session' as SessionId
  let active = 0
  let most = 0
  let finished = 0
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      for (let cycle = 0; cycle < 3; cycle++) {
        active++
        most = Math.max(most, active)
        active--
        await jobs.yieldSlot(id, 5)
      }
      finished++
    },
    report: vi.fn()
  })
  jobs.request(sessionId)
  jobs.request(other)
  await until(() => finished === 2)
  expect(most).toBe(1)
  await jobs.close()
})

test('a yield after close returns at once and takes no timer', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: vi.fn(async () => {}),
    report: vi.fn()
  })
  await jobs.close()
  const started = performance.now()
  await jobs.yieldSlot(sessionId, 60_000)
  expect(performance.now() - started).toBeLessThan(1_000)
})

test('a read for a resting job parks it, and the job runs again from its progress', async () => {
  const run = vi.fn(async (id: SessionId) => {
    await jobs.yieldSlot(id, 60_000)
  })
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run,
    report: vi.fn()
  })
  jobs.request(sessionId)
  await until(() => run.mock.calls.length === 1)
  const done = jobs.foreground(sessionId)
  // Parked: the rest is over and the job waits for its session to be free.
  await until(() => !jobs.isRunning(sessionId))
  done()
  await until(() => run.mock.calls.length === 2)
  await jobs.close()
})
test('a resume waits for a read of another session, not only its own', async () => {
  const log: string[] = []
  const other = 'other-session' as SessionId
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      await jobs.yieldSlot(id, 5)
      log.push('resumed')
    },
    report: vi.fn()
  })
  const read = jobs.foreground(other)
  jobs.request(sessionId)
  for (let i = 0; i < 20; i++)
    await new Promise(resolve => setTimeout(resolve, 2))
  expect(log).toEqual([])
  read()
  await until(() => log.length === 1)
  await jobs.close()
})

test('a read for a session does not wait for an unrelated admission', async () => {
  const jobs = createHistoryJobScheduler({
    assertOpen() {},
    run: async id => {
      await jobs.yieldSlot(id, 60_000)
    },
    report: vi.fn()
  })
  jobs.request(sessionId)
  await until(() => jobs.isRunning(sessionId))
  const admitted = jobs.foregroundAdmission()
  const done = jobs.foreground(sessionId)
  const read = jobs.serial(sessionId, async () => 'read')
  await expect(read).resolves.toBe('read')
  done()
  admitted()
  await jobs.close()
})

test('a read for one session does constant work, however many resumes are queued', async () => {
  // Counts operations during the reads, rather than timing them, so the result
  // does not depend on the machine's load. A queue walk re-adds each entry it
  // passes, and a per-session lookup is one Map call. Wrappers count by hand:
  // a spy would record each call with the very methods being counted.
  const measure = async (queued: number) => {
    let started = 0
    const jobs = createHistoryJobScheduler({
      assertOpen() {},
      run: async id => {
        started++
        await jobs.yieldSlot(id, 1)
      },
      report: vi.fn()
    })
    // Held admission keeps every resume queued once its rest is over.
    const admitted = jobs.foregroundAdmission()
    for (let i = 0; i < queued; i++) jobs.request(`queued-${i}` as SessionId)
    await until(() => started === queued)
    await new Promise(resolve => setTimeout(resolve, 20))
    const counts = { readded: 0, walked: 0, looked: 0 }
    const restores: (() => void)[] = []
    const wrap = (
      target: object,
      name: PropertyKey,
      count: (args: unknown[]) => void
    ) => {
      const record = target as Record<PropertyKey, unknown>
      const original = record[name] as (...args: unknown[]) => unknown
      record[name] = function (this: unknown, ...args: unknown[]) {
        count(args)
        return original.apply(this, args)
      }
      restores.push(() => {
        record[name] = original
      })
    }
    wrap(Array.prototype, 'push', args => {
      counts.readded += args.length
    })
    for (const name of [
      'entries',
      'values',
      'keys',
      'forEach',
      Symbol.iterator
    ])
      wrap(Map.prototype, name, () => {
        counts.walked++
      })
    for (const name of ['get', 'set', 'has', 'delete'])
      wrap(Map.prototype, name, () => {
        counts.looked++
      })
    try {
      const unrelated = 'unrelated-session' as SessionId
      for (let i = 0; i < 1_000; i++) jobs.foreground(unrelated)()
      return { ...counts }
    } finally {
      for (const restore of restores.reverse()) restore()
      admitted()
      await jobs.close()
    }
  }
  const few = await measure(5)
  const many = await measure(5_000)
  // The same work at any queue length: nothing is re-added or walked per read.
  expect(many.readded).toBe(few.readded)
  expect(many.walked).toBe(few.walked)
  expect(many.looked).toBe(few.looked)
}, 60_000)
