/** How long long work may hold the event loop before it gets a turn; fixed. */
const sliceMs = 10
/**
 * How often a read goes ahead of background work: about 200 ms of its own
 * work. A message page needs a few turns. A read with no usable index can walk
 * a whole history, and would hold up every other session for seconds; after
 * this many turns it shares the loop with background work instead.
 */
const readTurns = 20

type BeginYield = () => () => void

// One budget per lane for the whole process, so several at once still hand
// the loop back after one slice, not one slice each. Reads have their own:
// background work cannot spend it.
const started = { read: performance.now(), background: performance.now() }

/** Reads between two slices. They count only while handing back the loop. */
let waitingReads = 0

const yieldToLoop = () => new Promise<void>(resolve => setImmediate(resolve))

/** Hands the event loop back once, ahead of any background work. */
export const readTurn = async (beginYield?: BeginYield): Promise<void> => {
  const endYield = beginYield?.()
  waitingReads++
  try {
    await yieldToLoop()
  } finally {
    waitingReads--
    endYield?.()
  }
}

/**
 * Hands the event loop back, then again while a read is waiting for its turn.
 * A read that awaits anything else is not waiting here, so background work it
 * depends on keeps going.
 */
export const backgroundTurn = async (
  beginYield?: BeginYield
): Promise<void> => {
  const endYield = beginYield?.()
  do await yieldToLoop()
  while (waitingReads > 0)
  endYield?.()
}

const pause = async (
  lane: keyof typeof started,
  beginYield: BeginYield | undefined
): Promise<boolean> => {
  if (performance.now() - started[lane] < sliceMs) return false
  const asked = performance.now()
  await (lane === 'read' ? readTurn : backgroundTurn)(beginYield)
  // The first one back in this turn starts the lane's next slice.
  if (started[lane] < asked) started[lane] = performance.now()
  return true
}

/**
 * For long work nobody is watching a page for: the returned function settles
 * at once until a slice of work has run, then hands the event loop back
 * before letting the work go on. Reads go first.
 */
export const timeSlice =
  (beginYield?: BeginYield): (() => Promise<void>) =>
  async () => {
    await pause('background', beginYield)
  }

/**
 * The same for a foreground read, which waits at most for the slice already
 * running. A read that turns out to walk a long history joins the background
 * lane, so it cannot hold up shorter reads or starve other work.
 */
export const readSlice = (beginYield?: BeginYield): (() => Promise<void>) => {
  let turns = 0
  return async () => {
    if (await pause(turns < readTurns ? 'read' : 'background', beginYield))
      turns++
  }
}
