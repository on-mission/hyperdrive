import type { LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'

// Where the active conversation begins, kept as the log is written so that
// nothing has to read the log to say it. The rule is the handoff's (see
// `conversation/active.ts`): the turn the harness last compacted in, as long
// as that turn is still shown.

/** Rows are the store's own: below 0 lie in the store this one replaced. */
type Place = { entryId: string; row: number }

type TurnPlace = Place & {
  /** Its `turn.started`. The place is that of the message it answers, if any. */
  startId: string
  /** Absent when the turns before this one were never counted. */
  turn?: TurnId
}

export type ActivePointers = {
  /** Turns begun. Absent in a store with turns from before this was kept. */
  turns?: number
  running?: string | null
  /** The message the next turn answers. */
  message?: Place
  /** The newest turns still shown, oldest first. */
  recent: TurnPlace[]
  /** The turns the harness compacted in that are still shown, oldest first. */
  compacted: (TurnPlace & { by: string })[]
}

/** Enough for what a harness keeps through a compaction. */
const recentTurns = 8
/** A restore further back than this leaves the boundary unknown. */
const savedCompactions = 50

export const emptyPointers = (counted: boolean): ActivePointers => ({
  ...(counted ? { turns: 0 } : {}),
  recent: [],
  compacted: []
})

const without = (
  pointers: ActivePointers,
  turnIds: readonly TurnId[],
  eventIds: readonly string[]
): ActivePointers => {
  const turns = new Set(turnIds)
  const events = new Set(eventIds)
  // An uncounted turn can't be told from the ones cut away.
  const stays = ({ turn, startId }: TurnPlace) =>
    turn !== undefined && !turns.has(turn) && !events.has(startId)
  const { message: _message, ...rest } = pointers
  return {
    ...rest,
    recent: pointers.recent.filter(stays),
    compacted: pointers.compacted.filter(stays)
  }
}

export const advancePointers = (
  pointers: ActivePointers,
  entry: LogEntry,
  row: number
): ActivePointers => {
  switch (entry.type) {
    case 'message.user': {
      if (entry.sentBy !== undefined) return pointers
      if (entry.batchId !== undefined && pointers.message !== undefined)
        return pointers
      const running = pointers.running ?? undefined
      if (
        entry.steer &&
        running !== undefined &&
        (entry.turnId === undefined || entry.turnId === running)
      )
        return pointers
      return { ...pointers, message: { entryId: entry.id, row } }
    }
    case 'turn.started': {
      const { message, ...rest } = pointers
      const turns =
        pointers.turns === undefined ? undefined : pointers.turns + 1
      // A turn the vendor started has no message: one still waiting belongs
      // to the next turn a message starts.
      const answers = entry.startedBy === undefined ? message : undefined
      return {
        ...rest,
        ...(message !== undefined && answers === undefined ? { message } : {}),
        ...(turns === undefined ? {} : { turns }),
        running: entry.turnId ?? entry.id,
        recent: [
          ...pointers.recent,
          {
            ...(answers ?? { entryId: entry.id, row }),
            startId: entry.id,
            ...(turns === undefined ? {} : { turn: TurnId.nth(turns) })
          }
        ].slice(-recentTurns)
      }
    }
    case 'turn.completed':
      return { ...pointers, running: null }
    case 'compaction.finished': {
      if (entry.outcome !== 'completed' || entry.keptTurns === null)
        return pointers
      const kept = entry.keptTurns ?? 0
      const { recent, turns } = pointers
      // Counted, a turn cut away since is not mistaken for the one before it.
      const start =
        turns === undefined
          ? recent.at(-1 - kept)
          : recent.find(({ turn }) => turn === `T${turns - kept}`)
      if (start === undefined) return pointers
      return {
        ...pointers,
        compacted: [...pointers.compacted, { ...start, by: entry.id }].slice(
          -savedCompactions
        )
      }
    }
    case 'session.compacted':
      return without(pointers, entry.collapsedTurnIds, entry.collapsedEventIds)
    case 'session.restored':
      return without(pointers, entry.discardedTurnIds, entry.discardedEventIds)
    default:
      return pointers
  }
}

/** The pointers as the store that replaces this one keeps them. */
export const movePointers = (
  pointers: ActivePointers,
  rows: number
): ActivePointers => {
  const move = <Kept extends Place>(place: Kept): Kept => ({
    ...place,
    row: place.row - rows
  })
  return {
    ...pointers,
    ...(pointers.message === undefined
      ? {}
      : { message: move(pointers.message) }),
    recent: pointers.recent.map(move),
    compacted: pointers.compacted.map(move)
  }
}
