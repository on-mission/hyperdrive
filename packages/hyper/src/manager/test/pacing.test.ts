import { expect, test } from 'vitest'
import { createPacer } from '../pacing.js'

test('a paced job rests as long as each slice took, so it keeps to about half a core', () => {
  let clock = 0
  const pacer = createPacer(() => clock)
  const slices = [20, 5, 0.5, 12]
  let work = 0
  let rest = 0
  for (const took of slices) {
    // The slice itself.
    clock += took
    work += took
    // The rest owed after it, then the next slice starts when it ends.
    const owed = pacer.owed()
    expect(owed).toBeCloseTo(took)
    rest += owed
    clock += owed
    pacer.resume()
  }
  expect(rest / (work + rest)).toBeCloseTo(0.5)
})

test('a pacer owes nothing before any slice, and counts only from its last resume', () => {
  let clock = 100
  const pacer = createPacer(() => clock)
  expect(pacer.owed()).toBe(0)
  clock += 30
  expect(pacer.owed()).toBe(30)
  pacer.resume()
  expect(pacer.owed()).toBe(0)
  clock += 4
  expect(pacer.owed()).toBe(4)
})
