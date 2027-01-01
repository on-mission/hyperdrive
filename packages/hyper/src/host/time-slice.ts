/** The clock the budgets read. Only tests replace it, with `setClock`. */
let now: () => number = () => performance.now()

/**
 * Replaces the clock the budgets read, and starts both lanes at its current
 * time. Without an argument, restores the real clock. Tests only.
 */
export const setClock = (clock?: () => number): void => {
  now = clock ?? (() => performance.now())
  started.read = now()
  started.background = now()
  waitingReads = 0
}

/** How long long work may hold the event loop before it gets a turn; fixed. */
const sliceMs = 10
/**
 * How long one read may work ahead of background work. A message page needs
 * about 25 ms. A read with no usable index can walk a whole history, and
 * would hold up every other session for seconds; past this it shares the loop
 * with background work instead. This is time and not a count of turns, since
 * a read of large rows hands the loop back after every few of them.
 */
const readPriorityMs = 200
/**
 * How long background work gives way to reads before it runs one slice, no
 * matter how many reads overlap or follow each other. Then it gives way again.
 */
const longestWaitMs = 200

type BeginYield = () => () => void

// One budget per lane for the whole process, so several at once still hand
// the loop back after one slice, not one slice each. Reads have their own:
// background work cannot spend it.
const started = { read: now(), background: now() }

/** Reads between two slices. They count only while handing back the loop. */
let waitingReads = 0

const yieldToLoop = () => new Promise<void>(resolve => setImmediate(resolve))

/**
 * Hands the event loop back, then again while a read is waiting for its turn,
 * up to `longestWaitMs`. A read that awaits anything else is not waiting
 * here, so background work it depends on keeps going.
 */
export const backgroundTurn = async (): Promise<void> => {
  const asked = now()
  do await yieldToLoop()
  while (waitingReads > 0 && now() - asked < longestWaitMs)
}

const readTurn = async (): Promise<void> => {
  waitingReads++
  try {
    await yieldToLoop()
  } finally {
    waitingReads--
  }
}

const sliceOf =
  (lane: () => keyof typeof started, turn: () => Promise<void>) =>
  async (): Promise<void> => {
    const current = lane()
    if (now() - started[current] < sliceMs) return
    const asked = now()
    await turn()
    // The first one back in this turn starts the lane's next slice.
    if (started[current] < asked) started[current] = now()
  }

/**
 * For long work nobody is watching a page for: the returned function settles
 * at once until a slice of work has run, then hands the event loop back
 * before letting the work go on. Reads go first.
 */
export const timeSlice = (): (() => Promise<void>) =>
  sliceOf(() => 'background', backgroundTurn)

/** How one read hands the event loop back. Everything the read does shares it. */
export type ForegroundRead = {
  /** Hands the loop back now, after a step that is large on its own. */
  turn: () => Promise<void>
  /** Hands the loop back once a slice of work has run. */
  slice: () => Promise<void>
  /**
   * Call before waiting for a listener or a worker, and call what it returns
   * once that is done. Time in between is not the read's work.
   */
  away: () => () => void
}

/**
 * Turns for one foreground read, which go ahead of background work until the
 * read has worked for `readPriorityMs`. Work before either kind of turn
 * counts toward it; time spent waiting for a turn or `away` does not.
 */
export const foregroundRead = (beginYield?: BeginYield): ForegroundRead => {
  let worked = 0
  /** When the read's current stretch of work began; undefined while away. */
  let resumed: number | undefined = now()
  const stop = () => {
    if (resumed !== undefined) worked += now() - resumed
    resumed = undefined
  }
  const lane = () => (worked < readPriorityMs ? 'read' : 'background')
  const turn = async () => {
    stop()
    const endYield = beginYield?.()
    await (lane() === 'read' ? readTurn : backgroundTurn)()
    endYield?.()
    resumed = now()
  }
  const away = () => {
    stop()
    return () => {
      resumed = now()
    }
  }
  return { turn, slice: sliceOf(lane, turn), away }
}
