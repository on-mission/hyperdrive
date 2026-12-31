import type { SessionSettings } from '../events/values.js'
import type { TurnIndexCheckpointRow } from './turn-index-cache.js'

// A turn index checkpoint carries every turn, message, request and tool a
// later entry could name, so it grows with the history before it. A read of
// the active conversation starts from this smaller one: the newest of each,
// and whether older ones were left out. An entry that names one of those
// can't be placed from here, and the read says so (`reachesTrimmed`).

/** Turns, messages and compactions kept, newest last. */
const kept = { turns: 8, messages: 32, compactions: 32 }

export type ActiveCheckpointRow = TurnIndexCheckpointRow & {
  /** The settings the log had set by then for the agent that ran. */
  settings: { incarnation: string; settings: SessionSettings }
  /** Compactions finished before the ones kept were left out. */
  compactionsTrimmed: boolean
}

const newest = <T>(items: Iterable<T>, count: number): T[] =>
  [...items].slice(-count)

export const activeCheckpoint = (
  row: TurnIndexCheckpointRow,
  settings: ActiveCheckpointRow['settings']
): ActiveCheckpointRow => {
  const { projection, turnIndex, facts } = row
  const { active, latest } = turnIndex
  const recent = new Set(
    newest(turnIndex.vendorTurns, kept.turns).map(([, id]) => id)
  )
  if (active !== null) recent.add(active)
  const vendorTurns = turnIndex.vendorTurns.filter(([, id]) => recent.has(id))
  const messages = newest(
    turnIndex.messages.filter(
      ([, { turn }]) => turn === null || recent.has(turn)
    ),
    kept.messages
  )
  const named = new Set([
    ...recent,
    latest?.turn,
    ...messages.map(([, { turn }]) => turn)
  ])
  const finished = newest(projection.finishedCompactions, kept.compactions)
  return {
    ...row,
    settings,
    compactionsTrimmed: finished.length < projection.finishedCompactions.size,
    projection: {
      ...projection,
      // Tools and requests are no part of a handoff.
      tools: new Map(),
      stoppedTools: new Set(),
      finishedCompactions: new Set(finished),
      handoffs: new Map(newest(projection.handoffs, 1))
    },
    turnIndex: {
      ...turnIndex,
      turns: turnIndex.turns
        .filter(({ id }) => named.has(id))
        .map(turn => ('tools' in turn ? { ...turn, tools: [] } : turn)),
      vendorTurns,
      tools: [],
      messages,
      settledBatches: [],
      requests: [],
      trimmed: {
        turns: vendorTurns.length < turnIndex.vendorTurns.length,
        messages:
          messages.length < turnIndex.messages.length ||
          turnIndex.settledBatches.length > 0
      }
    },
    facts: {
      ...facts,
      vendorTurns: facts.vendorTurns.filter(([, id]) => recent.has(id)),
      openTools: []
    }
  }
}
