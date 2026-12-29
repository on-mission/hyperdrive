/** How long long reads may hold the event loop together before it gets a turn; fixed. */
const sliceMs = 10

// One budget for every long read in the process, so several at once still
// hand the loop back after one slice, not one slice each.
let started = performance.now()

const yieldToLoop = () => new Promise<void>(resolve => setImmediate(resolve))

/**
 * For long reads: the returned function settles at once until a slice of work
 * has run, then hands the event loop back before letting the read go on.
 */
export const timeSlice =
  (
    measureYield?: (pause: () => Promise<void>) => Promise<void>
  ): (() => Promise<void>) =>
  async () => {
    if (performance.now() - started < sliceMs) return
    const asked = performance.now()
    await (measureYield === undefined
      ? yieldToLoop()
      : measureYield(yieldToLoop))
    // The first read back in this turn starts the next slice.
    if (started < asked) started = performance.now()
  }
