/** This thread's CPU time, in ms: the work a slice did, not the time it waited. */
const threadCpuMs = (): number => {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}

/**
 * Paces a background job that works in slices. The job owes a rest as long as
 * its last slice's work took, so it keeps to about half of a core and other
 * work gets the rest. `owed` says how long the rest is; `resume` starts the
 * next slice.
 */
export const createPacer = (now: () => number = threadCpuMs) => {
  let since = now()
  return {
    owed: (): number => Math.max(0, now() - since),
    resume(): void {
      since = now()
    }
  }
}

export type Pacer = ReturnType<typeof createPacer>
