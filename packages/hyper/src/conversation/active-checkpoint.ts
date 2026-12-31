import { serialize } from 'node:v8'
import type { SessionSettings } from '../events/values.js'
import type { TurnIndexCheckpointRow } from './turn-index-cache.js'

// A turn index checkpoint carries every turn, message, request and tool a
// later entry could name, so it grows with the history before it. A read of
// the active conversation starts from this smaller one: the newest of each,
// and whether older ones were left out. An entry that names one of those
// can't be placed from here, and the read says so (`reachesTrimmed`).

/** Turns, messages and compactions kept, newest last. */
const kept = { turns: 8, messages: 32, compactions: 32 }
/** What those can name in turn. Past this many, nothing is encoded. */
const maxNamed = 1_000

/**
 * The most bytes one takes as saved, a few times what the newest of each
 * need. One turn can still name any number of messages: past this, the row
 * says only that, and the read uses the whole log.
 */
export const maxActiveCheckpointBytes = 64 * 1024

/** Saved in place of a checkpoint past the limit, so nothing tries to repair it. */
export type OversizedCheckpointRow = Pick<
  TurnIndexCheckpointRow,
  'position' | 'cursor'
> & { oversized: true }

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
): ActiveCheckpointRow | OversizedCheckpointRow => {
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
  const turns = turnIndex.turns.filter(({ id }) => named.has(id))
  const oversized: OversizedCheckpointRow = {
    position: row.position,
    cursor: row.cursor,
    oversized: true
  }
  const count = turns.reduce(
    (total, { batchMessages = [] }) => total + batchMessages.length,
    vendorTurns.length + projection.starts.size + projection.compactions.size
  )
  if (count > maxNamed) return oversized
  const finished = newest(projection.finishedCompactions, kept.compactions)
  const small: ActiveCheckpointRow = {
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
      turns: turns.map(turn =>
        'tools' in turn ? { ...turn, tools: [] } : turn
      ),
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
  return serialize(small).byteLength > maxActiveCheckpointBytes
    ? oversized
    : small
}
