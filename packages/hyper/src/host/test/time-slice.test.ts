import { expect, onTestFinished, test } from 'vitest'
import { backgroundTurn, readSlice, timeSlice } from '../time-slice.js'

const work = (ms: number) => {
  const from = performance.now()
  while (performance.now() - from < ms);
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
  const slice = readSlice(() => {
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

test('a read that walks a long history lets background work go on', async () => {
  const job = endless(1, backgroundTurn)
  await backgroundTurn()
  const read = await readBeside(job, 300)
  expect(read.background).toBeGreaterThan(1)
})

test('background work a read awaits is never held up by that read', async () => {
  const slice = readSlice()
  work(11)
  await slice()
  let done = false
  await (async () => {
    for (let turn = 0; turn < 3; turn++) await backgroundTurn()
    done = true
  })()
  expect(done).toBe(true)
})
