import { expect, test } from 'vitest'
import {
  beginStartupCatchUp,
  describeCatchUp,
  withCatchUpScope
} from '../startup-phases.js'

test('a reported run describes its catch-up, with the time before and after it', () => {
  let clock = 1000
  const clockNow = performance.now
  performance.now = () => clock
  try {
    const scope = {}
    const began = clock
    withCatchUpScope(scope, () => {
      clock += 5
      const catchUp = beginStartupCatchUp('session-a')!
      clock += 3
      const fold = catchUp.fold()
      clock += 20
      fold()
      catchUp.row(120)
      const commit = catchUp.commit()
      clock += 7
      commit()
      catchUp.end()
    })
    clock += 2
    expect(describeCatchUp(scope, began, clock)).toBe(
      ' beforeCatchUpMs=5.0 catchUpMs=30.0 foldMs=20.0 commitMs=7.0 otherCatchUpMs=3.0 afterCatchUpMs=2.0 catchUpRows=1 catchUpBytes=120'
    )
  } finally {
    performance.now = clockNow
  }
})

test('nothing is timed outside a reported run, and a run without a catch-up says so', () => {
  // Outside a reported run no catch-up is measured at all.
  expect(beginStartupCatchUp('unreported')).toBeUndefined()
  const scope = {}
  expect(describeCatchUp(scope, 0, 1)).toBe(' catchUp=none')
})
