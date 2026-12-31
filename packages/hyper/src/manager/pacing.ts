/**
 * Paces a background job that works in slices. The job owes a rest as long as
 * its last slice took, so it keeps to about half of a core and other work
 * gets the rest. `owed` says how long the rest is; `resume` starts the next
 * slice.
 */
export const createPacer = (now: () => number = () => performance.now()) => {
  let since = now()
  return {
    owed: (): number => Math.max(0, now() - since),
    resume(): void {
      since = now()
    }
  }
}

export type Pacer = ReturnType<typeof createPacer>
