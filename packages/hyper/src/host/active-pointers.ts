import type { LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'

// Where the active conversation begins, folded over the log. The store keeps
// the fold as the log is written, so nothing has to read the log to say it;
// a read of the log folds the same thing over what it read.
//
// The rule: it begins at the turn the harness last compacted in, or at the
// earliest turn it kept messages of. Only a compaction the harness confirmed
// counts, and only when the log proves which turn it happened in and which
// turn it kept. A restore or a summary that takes any of that away takes the
// compaction with it, and the one before counts again.

/** Rows are the store's own: below 0 lie in the store this one replaced. */
type Place = { entryId: string; row: number }

/** A turn by its `turn.started`. */
type Turn = {
  startId: string
  /** Absent when the turns before this one were never counted. */
  turn?: TurnId
}

type TurnPlace = Turn &
  Place & {
    /** The harness's id for it, until the session moves to another binding. */
    vendorId?: string
    /** Whether the conversation showed anything before it. */
    earlier: boolean
  }

/** A compaction, at the start of the turn the active conversation begins with. */
export type CompactionMark = Turn &
  Place & {
    earlier: boolean
    /** The turn the harness compacted in. */
    owner: Turn
    /** The last turn begun when the harness said so. */
    through: Turn
    /** The `compaction.finished`. */
    by: string
  }

export type ActivePointers = {
  /** Turns begun. Absent in a store with turns from before this was kept. */
  turns?: number
  /** Whether the conversation shows anything. */
  shown: boolean
  running?: string | null
  /** The message the next turn answers. */
  message?: Place
  /** The newest turns still shown, oldest first. */
  recent: TurnPlace[]
  /** The compactions that still count, oldest first. */
  compacted: CompactionMark[]
}

/** Enough for what a harness keeps through a compaction. */
const recentTurns = 8
/** A restore further back than this leaves the boundary unknown. */
const savedCompactions = 50

/** `begun` turns came before; undefined when they were never counted. */
export const emptyPointers = (begun: number | undefined): ActivePointers => ({
  ...(begun === undefined ? {} : { turns: begun }),
  shown: begun !== 0,
  recent: [],
  compacted: []
})

const turnOf = ({ startId, turn }: Turn): Turn => ({
  startId,
  ...(turn === undefined ? {} : { turn })
})

/** On another binding, no turn before is one the harness can name. */
const rebound = (pointers: ActivePointers): ActivePointers => ({
  ...pointers,
  running: null,
  recent: pointers.recent.map(({ vendorId: _vendorId, ...place }) => place)
})

const without = (
  pointers: ActivePointers,
  turnIds: readonly TurnId[],
  eventIds: readonly string[],
  shown: boolean
): ActivePointers => {
  const turns = new Set(turnIds)
  const events = new Set(eventIds)
  // An uncounted turn can't be told from the ones cut away.
  const stays = ({ turn, startId }: Turn) =>
    turn !== undefined && !turns.has(turn) && !events.has(startId)
  const { message: _message, ...rest } = pointers
  return rebound({
    ...rest,
    shown,
    recent: pointers.recent.filter(stays),
    compacted: pointers.compacted.filter(
      mark =>
        stays(mark) &&
        stays(mark.owner) &&
        stays(mark.through) &&
        !events.has(mark.by)
    )
  })
}

/** What `entry` proves, or undefined when it proves no boundary. */
const markOf = (
  { recent, running }: ActivePointers,
  entry: Extract<LogEntry, { type: 'compaction.finished' }>,
  unconfirmed: ReadonlySet<string>
): CompactionMark | undefined => {
  if (
    entry.outcome !== 'completed' ||
    entry.helperId !== undefined ||
    entry.unreported === true ||
    unconfirmed.has(entry.id) ||
    entry.fallback === true ||
    entry.keptTurns === null
  )
    return undefined
  const through = recent.at(-1)
  // With no turn named, it happened after the last turn, as long as that one
  // is over and was the harness's own.
  const owners =
    entry.turnId === null
      ? running == null && through?.vendorId !== undefined
        ? [through]
        : []
      : recent.filter(({ vendorId }) => vendorId === entry.turnId)
  const [owner] = owners
  if (through === undefined || owner === undefined || owners.length > 1)
    return undefined
  const kept = entry.keptTurns ?? 0
  // Counted, a turn cut away since is not mistaken for the one before it.
  const start =
    owner.turn === undefined
      ? recent[recent.indexOf(owner) - kept]
      : recent.find(
          ({ turn }) => turn === `T${Number(owner.turn?.slice(1)) - kept}`
        )
  if (start === undefined) return undefined
  const { entryId, row, earlier } = start
  return {
    entryId,
    row,
    ...turnOf(start),
    earlier,
    owner: turnOf(owner),
    through: turnOf(through),
    by: entry.id
  }
}

export const advancePointers = (
  pointers: ActivePointers,
  entry: LogEntry,
  row: number,
  /** Compactions not known to have happened, as the projection found them. */
  unconfirmed: ReadonlySet<string>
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
        shown: true,
        running: entry.turnId ?? entry.id,
        recent: [
          ...pointers.recent,
          {
            ...(answers ?? { entryId: entry.id, row }),
            startId: entry.id,
            ...(turns === undefined ? {} : { turn: TurnId.nth(turns) }),
            ...(entry.turnId === undefined ? {} : { vendorId: entry.turnId }),
            earlier: pointers.shown
          }
        ].slice(-recentTurns)
      }
    }
    case 'turn.completed': {
      // A late end of an earlier turn leaves the one running now.
      const another =
        entry.turnId !== undefined &&
        entry.turnId !== pointers.running &&
        pointers.recent.at(-1)?.vendorId !== undefined
      return another ? pointers : { ...pointers, running: null }
    }
    case 'compaction.finished': {
      const mark = markOf(pointers, entry, unconfirmed)
      if (mark === undefined) return pointers
      return {
        ...pointers,
        compacted: [...pointers.compacted, mark].slice(-savedCompactions)
      }
    }
    case 'session.compacted':
      return without(
        pointers,
        entry.collapsedTurnIds,
        entry.collapsedEventIds,
        true
      )
    case 'session.restored':
      return without(
        pointers,
        entry.discardedTurnIds,
        entry.discardedEventIds,
        entry.keptTurnIds.length > 0
      )
    case 'session.switched':
    case 'session.rebound':
    case 'session.forked':
      return rebound(pointers)
    default:
      return pointers
  }
}

/** Marks with their rows counted from `rows` further back. */
export const moveMarks = (
  marks: readonly CompactionMark[],
  rows: number
): CompactionMark[] => marks.map(mark => ({ ...mark, row: mark.row + rows }))

/** The pointers as the store that replaces this one keeps them. */
export const movePointers = (
  pointers: ActivePointers,
  rows: number
): ActivePointers => ({
  ...pointers,
  ...(pointers.message === undefined
    ? {}
    : { message: { ...pointers.message, row: pointers.message.row - rows } }),
  recent: pointers.recent.map(place => ({ ...place, row: place.row - rows })),
  compacted: moveMarks(pointers.compacted, -rows)
})
