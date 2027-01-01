import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest'
import {
  backgroundTurn,
  foregroundRead,
  setClock,
  timeSlice
} from '../time-slice.js'

// A fake clock: work advances it instead of spinning the CPU, so the budgets
// are the same on every run and under any machine load.
let virtual = 0
beforeEach(() => {
  virtual = 0
  setClock(() => virtual)
})
afterEach(() => setClock())

const work = (ms: number) => {
  virtual += ms
}

/** Runs until the test ends, counting what it finished. */
const endless = (unitMs: number, turn: () => Promise<void>) => {
  const progress = { units: 0 }
  let stopped = false
  const running = (async () => {
    while (!stopped) {
      work(unitMs)
      progress.units++
      await turn()
    }
  })()
  onTestFinished(async () => {
    stopped = true
    await running
  })
  return progress
}

/** Counts how often background work ran while a read of `units` ms went on. */
const readBeside = async (
  background: { units: number },
  units: number
): Promise<{ handBacks: number; background: number }> => {
  let handBacks = 0
  const { slice } = foregroundRead(() => {
    handBacks++
    return () => {}
  })
  const before = background.units
  for (let unit = 0; unit < units; unit++) {
    work(1)
    await slice()
  }
  return { handBacks, background: background.units - before }
}

test('a read never waits for a second slice of a background job', async () => {
  const job = endless(35, backgroundTurn)
  await backgroundTurn()
  const read = await readBeside(job, 60)
  expect(read.handBacks).toBeGreaterThan(1)
  expect(read.background).toBeLessThanOrEqual(1)
  const after = job.units
  await backgroundTurn()
  expect(job.units).toBeGreaterThan(after)
})

test('a long walk neither runs during a read nor spends its time budget', async () => {
  const walk = endless(1, timeSlice())
  await backgroundTurn()
  const read = await readBeside(walk, 60)
  // Sixty units on a shared budget would hand the loop back sixty times.
  expect(read.handBacks).toBeLessThan(15)
  // At most the slice that was already due when the read began.
  expect(read.background).toBeLessThanOrEqual(12)
})

test('one large read lets background work go on, whichever turns it takes', async () => {
  const job = endless(1, backgroundTurn)
  await backgroundTurn()
  const { slice, turn } = foregroundRead()
  // A page's worth of work, handing back after every step, goes first.
  let before = job.units
  for (let step = 0; step < 50; step++) {
    work(1)
    await turn()
  }
  expect(job.units - before).toBeLessThanOrEqual(2)
  // Past its priority the read alternates with background work.
  for (let step = 0; step < 200; step++) {
    work(1)
    await turn()
  }
  before = job.units
  for (let step = 0; step < 40; step++) {
    work(1)
    await turn()
  }
  expect(job.units - before).toBeGreaterThanOrEqual(30)
  // Turns taken by `turn` also use up the priority of `slice`.
  before = job.units
  for (let step = 0; step < 60; step++) {
    work(1)
    await slice()
  }
  expect(job.units - before).toBeGreaterThanOrEqual(2)
})

test('waiting for someone else does not use up the priority of a read', async () => {
  const job = endless(1, backgroundTurn)
  const { turn, away } = foregroundRead()
  const before = job.units
  const back = away()
  // 250 ms of waiting, in small steps while background work runs.
  for (let step = 0; step < 50; step++) {
    virtual += 5
    await new Promise(resolve => setImmediate(resolve))
  }
  // The wait itself holds nothing up.
  expect(job.units - before).toBeGreaterThan(20)
  back()
  const resumed = job.units
  for (let step = 0; step < 50; step++) {
    work(1)
    await turn()
  }
  expect(job.units - resumed).toBeLessThanOrEqual(2)
})

test('overlapping and back-to-back reads cannot hold up background work for good', async () => {
  const job = endless(1, backgroundTurn)
  const walk = endless(1, timeSlice())
  await backgroundTurn()
  const before = { job: job.units, walk: walk.units }
  const until = virtual + 1000
  // Every read stays well inside its own priority; together they never stop.
  const reader = async () => {
    while (virtual < until) {
      const { turn } = foregroundRead()
      for (let step = 0; step < 20; step++) {
        work(1)
        await turn()
      }
    }
  }
  await Promise.all([reader(), reader()])
  expect(job.units - before.job).toBeGreaterThanOrEqual(3)
  expect(walk.units - before.walk).toBeGreaterThanOrEqual(3)
  // They still give way most of the time.
  expect(job.units - before.job).toBeLessThanOrEqual(8)
})

test('background work a read awaits is never held up by that read', async () => {
  const { slice } = foregroundRead()
  work(11)
  await slice()
  let done = false
  await (async () => {
    for (let turn = 0; turn < 3; turn++) await backgroundTurn()
    done = true
  })()
  expect(done).toBe(true)
})
