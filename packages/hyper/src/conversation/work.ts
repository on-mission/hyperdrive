import { timeSlice } from '../host/time-slice.js'

/** A shared wall-clock budget for a sequence of bounded units of work. */
export const sliceWork = (signal?: AbortSignal) => {
  const slice = timeSlice()
  let steps = 0
  return (): Promise<void> | undefined => {
    if (++steps < 128) return
    steps = 0
    signal?.throwIfAborted()
    return slice()
  }
}

export const finishWork = <T>(work: Generator<void, T>): T => {
  for (;;) {
    const step = work.next()
    if (step.done) return step.value
  }
}

export const finishWorkInSlices = async <T>(
  work: Generator<void, T>,
  budget: ReturnType<typeof sliceWork>
): Promise<T> => {
  for (;;) {
    const step = work.next()
    if (step.done) return step.value
    const pause = budget()
    if (pause !== undefined) await pause
  }
}
