import type { NamedModel } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import type { TurnId } from '../events/turn-id.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { formatHandoffInSteps, type HandoffPart } from './format-handoff.js'
import type { SnapshotRead } from './history.js'
import { handoffParts, prepareTurns } from './prepared-turns.js'
import {
  compactedTurn,
  completedCompaction,
  publishedTurnIndex,
  readTurnWindow
} from './turn-index-cache.js'
import type { PreparedTurns } from './turns.js'
import { finishWorkInSlices, sliceWork } from './work.js'

// The active conversation: what the agent still had in context, as the log
// tells it. It begins with the turn the harness last compacted in, as long as
// that turn is still shown: a restore that discards it brings the compaction
// before it back, and a Hyper summary that replaces it stands for it. With no
// such turn, the whole conversation is active.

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

/** Where the shown turns of `range` begin to be active. Null: at their start. */
export function* activeStartInSteps(
  entries: readonly LogEntry[],
  { index, visibleTurns }: Pick<PreparedTurns, 'index' | 'visibleTurns'>,
  range?: TurnRange,
  offset = 0
): Generator<void, ActiveStart | null> {
  let shown = visibleTurns
  if (range !== undefined) {
    const pivot = 'above' in range ? range.above : range.below
    const at = shown.findIndex(
      item => item.kind === 'turn' && item.turn.id === pivot
    )
    if (at >= 0) shown = 'above' in range ? shown.slice(0, at) : shown.slice(at)
  }
  const turns = new Set<TurnId>()
  for (const item of shown) {
    if (item.kind === 'turn') turns.add(item.turn.id)
    yield
  }
  // Turns are in the order they began. A window's first can have begun
  // before it.
  let begun = index.turns.length
  for (const entry of entries) {
    if (entry.type === 'turn.started') begun--
    yield
  }
  let start: ActiveStart | null = null
  for (const [position, entry] of entries.entries()) {
    yield
    if (entry.type === 'turn.started') begun++
    if (!completedCompaction(entry)) continue
    const turn = index.turns[(compactedTurn(entry, begun) ?? 0) - 1]?.id
    if (turn === undefined || !turns.has(turn)) continue
    const first = shown[0]
    start = {
      turn,
      at: offset + position,
      earlier: first?.kind !== 'turn' || first.turn.id !== turn,
      summary: entry.summary
    }
  }
  return start
}

/**
 * The parts from `start` on, after what the harness said of the ones before.
 * `anchored` parts already begin after what the reader has seen.
 */
export const activeParts = (
  parts: readonly HandoffPart[],
  start: ActiveStart | null,
  anchored = false
): readonly HandoffPart[] => {
  if (start === null) return parts
  const { summary } = start
  const at = parts.findIndex(
    part => part.kind === 'turn' && part.id === start.turn
  )
  if (at < 0) return parts
  const earlier = anchored
    ? parts
        .slice(0, at)
        .some(part => part.kind === 'turn' || part.kind === 'summary')
    : start.earlier
  return [
    {
      kind: 'compacted',
      earlier,
      summary: summary === undefined ? undefined : { text: summary }
    },
    ...parts
      .slice(at)
      .filter(part => part.kind !== 'harness-summary' || part.text !== summary)
  ]
}

type KeeperHost = ReturnType<typeof createKeeperHost>

export type ActiveHost = Pick<
  KeeperHost,
  'historySnapshot' | 'historyPages' | 'guardHistoryEpoch' | 'prepareHistory'
> &
  Partial<Pick<KeeperHost, 'readTurnIndexRow' | 'saveTurnIndex'>> & {
    requestTurnIndex?(sessionId: SnapshotRead['view']['sessionId']): void
  }

type ActiveOptions = {
  name: (provider: string, model: string) => NamedModel
  /** Only the turns before this one. */
  above?: TurnId | undefined
  signal?: AbortSignal | undefined
}

/**
 * The part of the log the active conversation lies in, from the turn index.
 * Undefined when only a read of the whole log can answer: there is no index
 * yet, the harness never compacted, or the part doesn't show what the index
 * says it should.
 */
export const readActive = async (
  host: ActiveHost,
  at: SnapshotRead,
  options: ActiveOptions
) => {
  const { readTurnIndexRow, saveTurnIndex } = host
  if (readTurnIndexRow === undefined || saveTurnIndex === undefined)
    return undefined
  const { above, signal } = options
  const given = {
    name: options.name,
    ...(signal === undefined ? {} : { signal })
  }
  try {
    const published = await publishedTurnIndex(
      { ...host, readTurnIndexRow, saveTurnIndex },
      at,
      given
    )
    if (published === undefined) return undefined
    const { head } = published
    // Turns saved under one start id are told apart only by the whole read.
    const starts = new Set(head.turns.map(turn => turn.startId))
    if (starts.size !== head.turns.length) return undefined
    const shown = new Map<TurnId, number>()
    for (const [position, item] of head.restoreItems.entries())
      if (item.kind === 'turn' && item.turnIds[0] !== undefined)
        shown.set(item.turnIds[0], position)
    const end =
      above === undefined ? head.restoreItems.length : shown.get(above)
    if (end === undefined) return undefined
    const mark = head.compactions.findLast(
      ({ turn }) => (shown.get(turn) ?? end) < end
    )
    if (mark === undefined) return undefined
    const window = await readTurnWindow(
      published.host,
      at.view.sessionId,
      {
        fromTurn: mark.turn,
        ...(above === undefined ? {} : { toTurn: above })
      },
      { ...given, at, head, restore: true }
    )
    if (window === undefined || (above === undefined && !window.coversEnd))
      return undefined
    const finished = window.entries[mark.at - window.offset]
    if (finished === undefined || !completedCompaction(finished))
      return undefined
    const budget = sliceWork(signal)
    const prepared = await prepareTurns(
      window.entries,
      window.initialBindingId,
      budget,
      window
    )
    const first = shown.get(mark.turn) ?? 0
    const from = prepared.visibleTurns.findIndex(
      item => item.kind === 'turn' && item.turn.id === mark.turn
    )
    if (from < 0) return undefined
    const through = above === undefined ? end : end + 1
    const ids = prepared.visibleTurns
      .slice(from, above === undefined ? undefined : from + through - first)
      .map(item =>
        item.kind === 'turn' ? item.turn.started : item.compaction.id
      )
    const expected = head.restoreItems.slice(first, through)
    if (
      ids.length !== expected.length ||
      expected.some((item, position) => item.id !== ids[position])
    )
      return undefined
    at.check()
    const start: ActiveStart = {
      turn: mark.turn,
      at: mark.at,
      earlier: first > 0,
      summary: finished.summary
    }
    return { window, prepared, start }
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
