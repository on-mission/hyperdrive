import { expect, test } from 'vitest'
import { beginStartupCatchUp, describeCatchUp } from '../startup-phases.js'

test('a run reports what its catch-up took, with the time before and after it', () => {
  let clock = 1000
  const clockNow = performance.now
  performance.now = () => clock
  try {
    const began = clock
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
    clock += 2
    expect(describeCatchUp('session-a', began, clock)).toBe(
      ' beforeCatchUpMs=5.0 catchUpMs=30.0 foldMs=20.0 commitMs=7.0 otherCatchUpMs=3.0 afterCatchUpMs=2.0 catchUpRows=1 catchUpBytes=120 catchUpSlices=0 longestCatchUpSliceMs=0.0'
    )
    // Taken once: a later run that did not catch up says so.
    expect(describeCatchUp('session-a', began, clock)).toBe(' catchUp=none')
  } finally {
    performance.now = clockNow
  }
})
