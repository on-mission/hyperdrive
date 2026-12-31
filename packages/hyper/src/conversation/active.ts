import type { NamedModel } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import type { TurnId } from '../events/turn-id.js'
import { HyperFailure } from '../failure.js'
import {
  advancePointers,
  type CompactionMark,
  emptyPointers
} from '../host/active-pointers.js'
import type { createKeeperHost } from '../host/host.js'
import { formatHandoffInSteps, type HandoffPart } from './format-handoff.js'
import type { SnapshotRead } from './history.js'
import { handoffParts, prepareTurns } from './prepared-turns.js'
import { readTailWindow, type TurnReadWindow } from './turn-index-cache.js'
import type { PreparedTurns } from './turns.js'
import { finishWorkInSlices, sliceWork } from './work.js'

// The active conversation: what the agent still had in context, as the log
// tells it. It begins where `host/active-pointers.ts` says the harness's last
// confirmed compaction left it. With no such compaction, the whole
// conversation is active.

/** Where the active conversation begins. */
export type ActiveStart = {
  turn: TurnId
  /** The compaction's position in the log. */
  at: number
  /** Whether the conversation shows anything before that turn. */
  earlier: boolean
  /** The harness's own summary of what it compacted. */
  summary?: string | undefined
}

/** Turns before `above`, or from `below` on. */
export type TurnRange = { above: TurnId } | { below: TurnId }

const numberOf = (turn: TurnId): number => Number(turn.slice(1))

/**
 * The compaction the turns of `range` begin at. One that came after turns
 * outside the range began says nothing about the ones before.
 */
export const lastMark = (
  marks: readonly CompactionMark[],
  range?: TurnRange
): (CompactionMark & { turn: TurnId }) | undefined => {
  for (let at = marks.length - 1; at >= 0; at--) {
    const mark = marks[at]!
    const { turn, through } = mark
    if (turn === undefined || through.turn === undefined) continue
    if (range === undefined) return { ...mark, turn }
    if ('above' in range) {
      if (numberOf(through.turn) < numberOf(range.above))
        return { ...mark, turn }
    } else if (numberOf(turn) >= numberOf(range.below))
      return { ...mark, turn, earlier: turn !== range.below }
  }
  return undefined
}

/** A log, and the compactions in it not known to have happened. */
export type ActiveRead = {
  entries: readonly LogEntry[]
  unconfirmed: ReadonlySet<string>
}

/** Where the shown turns of `range` begin to be active. Null: at their start. */
export function* activeStartInSteps(
  { entries, unconfirmed }: ActiveRead,
  { index, positions }: Pick<PreparedTurns, 'index' | 'positions'>,
  range?: TurnRange
): Generator<void, ActiveStart | null> {
  const first = entries.find(entry => entry.type === 'turn.started')
  const begun = index.turns.find(turn => turn.started === first?.id)
  if (begun === undefined) return null
  let pointers = emptyPointers(numberOf(begun.id) - 1)
  const finishes = new Map<string, number>()
  for (const [row, entry] of entries.entries()) {
    const before = pointers.compacted
    pointers = advancePointers(pointers, entry, row, unconfirmed)
    if (entry.type === 'compaction.finished' && pointers.compacted !== before)
      finishes.set(entry.id, row)
    yield
  }
  const mark = lastMark(pointers.compacted, range)
  const newest = entries.at(-1)
  const end = newest === undefined ? undefined : positions.get(newest.id)
  const row = mark === undefined ? undefined : finishes.get(mark.by)
  if (mark === undefined || end === undefined || row === undefined) return null
  const finished = entries[row]
  return {
    turn: mark.turn,
    at: end - (entries.length - 1) + row,
    earlier: mark.earlier,
    summary:
      finished?.type === 'compaction.finished' ? finished.summary : undefined
  }
}

/**
 * The parts from `start` on, after what the harness said of the ones before.
 * What it said before that compaction is behind it, also in the same turn.
 * `anchored` parts already begin after what the reader has seen.
 */
export const activeParts = (
  placed: readonly { position: number; part: HandoffPart }[],
  start: ActiveStart | null,
  anchored = false
): readonly HandoffPart[] => {
  const parts = placed.map(({ part }) => part)
  if (start === null) return parts
  const { summary } = start
  const at = parts.findIndex(
    part => part.kind === 'turn' && part.id === start.turn
  )
  if (at < 0) return parts
  // Hyper's summary of turns before the start stands before it.
  const before = (part: HandoffPart) =>
    part.kind === 'summary' &&
    part.replaces.every(id => numberOf(id) < numberOf(start.turn))
  const earlier = anchored
    ? parts.some(
        (part, position) =>
          before(part) ||
          (position < at && (part.kind === 'turn' || part.kind === 'summary'))
      )
    : start.earlier
  return [
    {
      kind: 'compacted',
      earlier,
      summary: summary === undefined ? undefined : { text: summary }
    },
    ...placed
      .slice(at)
      .filter(({ position, part }) =>
        part.kind === 'harness-summary' ? position > start.at : !before(part)
      )
      .map(({ part }) => part)
  ]
}

type KeeperHost = ReturnType<typeof createKeeperHost>

export type ActiveHost = Pick<
  KeeperHost,
  'historySnapshot' | 'historyPages' | 'guardHistoryEpoch' | 'prepareHistory'
> &
  Partial<Pick<KeeperHost, 'readTurnIndexRow' | 'saveTurnIndex'>> & {
    requestTurnIndex?(
      sessionId: SnapshotRead['view']['sessionId'],
      rebuild?: boolean,
      checkpoint?: number
    ): void
  }

type ActiveOptions = {
  name: (provider: string, model: string) => NamedModel
  /** Only the turns before this one. */
  above?: TurnId | undefined
  signal?: AbortSignal | undefined
}

/**
 * The part of the log the active conversation lies in: from the index
 * checkpoint before the start the saved summary names, to the log's end.
 * Undefined when only a read of the whole log can answer: the harness never
 * compacted, there is no usable checkpoint list, or the part doesn't prove
 * the start by itself.
 */
export const readActive = async (
  host: ActiveHost,
  at: SnapshotRead,
  options: ActiveOptions
): Promise<
  | {
      window: TurnReadWindow
      prepared: PreparedTurns
      start: ActiveStart
    }
  | undefined
> => {
  const { above, signal } = options
  const range = above === undefined ? undefined : { above }
  const mark = lastMark(at.view.compactions, range)
  if (mark === undefined) return undefined
  try {
    const window = await readTailWindow(host, at, mark.row, options)
    if (window === undefined) return undefined
    const budget = sliceWork(signal)
    const prepared = await prepareTurns(
      window.entries,
      window.initialBindingId,
      budget,
      window
    )
    const { index, entries } = window
    const { byId, positions, visibleTurns } = prepared
    const start = await finishWorkInSlices(
      activeStartInSteps(window, prepared, range),
      budget
    )
    if (start?.turn !== mark.turn || positions.get(mark.by) !== start.at)
      return undefined
    // The same turn started twice can be told apart only by the whole read.
    const starts = new Set(index.turns.map(turn => turn.started))
    if (starts.size !== index.turns.length) return undefined
    const active = (turn: TurnId) => numberOf(turn) >= numberOf(mark.turn)
    for (const { id, you, batchMessages = [] } of index.turns)
      if (
        active(id) &&
        (window.answersEarlier.has(id) ||
          [you, ...batchMessages].some(
            message => message !== null && !byId.has(message)
          ))
      )
        // It answers a message from before the part.
        return undefined
    // Hyper's summary of turns on both sides of the start stands where the
    // first thing it replaced stood, which the part doesn't have.
    for (const entry of entries)
      if (
        entry.type === 'session.compacted' &&
        entry.collapsedTurnIds.some(active) &&
        !(
          entry.collapsedTurnIds.every(active) &&
          entry.collapsedEventIds.every(id => byId.has(id))
        )
      )
        return undefined
    if (
      !visibleTurns.some(
        item => item.kind === 'turn' && item.turn.id === mark.turn
      )
    )
      return undefined
    // A late item of a turn from before the part: whether that turn is still
    // shown can't be told. One from before the start is left out either way.
    const begun = index.turns.find(({ id }) => id === mark.turn)
    const from = positions.get(begun?.started ?? '')
    if (
      from === undefined ||
      index.items.some(
        ({ position, turn }) =>
          turn !== null && position > from && !byId.has(turn.started)
      )
    )
      return undefined
    at.check()
    return { window, prepared, start: { ...start, earlier: mark.earlier } }
  } catch (error) {
    at.check()
    signal?.throwIfAborted()
    if (error instanceof HyperFailure && error.kind === 'cancelled') throw error
    // The index is a cache: the saved conversation still answers.
    return undefined
  }
}

/** The default handoff text of the active conversation, or undefined as `readActive`. */
export const activeHandoff = async (
  host: ActiveHost,
  at: SnapshotRead,
  options: ActiveOptions
): Promise<string | undefined> => {
  const active = await readActive(host, at, options)
  if (active === undefined) return undefined
  const { window, prepared, start } = active
  const budget = sliceWork(options.signal)
  const parts = await handoffParts(
    budget,
    window.entries,
    window.initialBindingId,
    window.definition,
    { sessionId: at.view.sessionId },
    options.name,
    false,
    options.above === undefined ? undefined : { above: options.above },
    window,
    prepared
  )
  at.check()
  return (
    await finishWorkInSlices(
      formatHandoffInSteps(activeParts(parts, start)),
      budget
    )
  ).text
}
