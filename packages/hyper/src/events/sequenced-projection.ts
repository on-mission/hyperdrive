import type { createSharedProjection } from './projection.js'
import type { SharedEntry } from './schema.js'
import { entrySequence, sequenceStride } from './sequence.js'

type Projection = ReturnType<typeof createSharedProjection>
type History = Parameters<Projection>[0]
export type SequencedEntry = SharedEntry & { seq: number }
export type SequencedProjectionCheckpoint = {
  projection: ReturnType<Projection['checkpoint']>
  through: number
  lastSeq: number | null
  lastEntryId: string | null
  overflow: boolean
}

/**
 * The canonical release unit is a whole saved row. Held approvals and the
 * session state travel with the projection checkpoint. When a later row
 * releases those entries, they take positions in that later row.
 */
export const createSequencedProjection = (
  create: (
    checkpoint?: SequencedProjectionCheckpoint['projection']
  ) => Projection,
  checkpoint?: SequencedProjectionCheckpoint
) => {
  const projection = create(checkpoint?.projection)
  let through = checkpoint?.through ?? 0
  let lastSeq = checkpoint?.lastSeq ?? null
  let lastEntryId = checkpoint?.lastEntryId ?? null
  let overflow = checkpoint?.overflow ?? false
  let drainingRow = false
  const iterate = function* (
    history: History,
    observe?: Parameters<Projection['iterate']>[2],
    observeUsage?: Parameters<Projection['iterate']>[3]
  ): Generator<SharedEntry | SequencedEntry> {
    if (drainingRow) throw Error('The previous projection row was not drained')
    for (const row of history.entries) {
      drainingRow = true
      const position = row.cursor.entry
      const end = entrySequence(position, sequenceStride - 1)
      if (end === undefined) overflow = true
      let index = 0
      for (const entry of projection.iterate(
        { ...history, entries: [row] },
        true,
        observe,
        observeUsage
      )) {
        if (entry === undefined) continue
        const seq = entrySequence(position, index++)
        if (seq === undefined) overflow = true
        if (overflow || seq === undefined) yield entry
        else {
          lastSeq = seq
          lastEntryId = entry.id
          yield { ...entry, seq }
        }
      }
      if (end !== undefined) through = end
      drainingRow = false
    }
  }
  return {
    iterate,
    position: () => ({ through, lastSeq, lastEntryId, overflow }),
    hasPending: () => projection.hasPending(),
    readerCheckpoint: projection.readerCheckpoint,
    fitsRetainedBytes: projection.fitsRetainedBytes,
    checkpoint: (copy = true): SequencedProjectionCheckpoint => {
      if (drainingRow)
        throw Error('Cannot checkpoint a partially drained projection row')
      return {
        projection: projection.checkpoint(copy),
        through,
        lastSeq,
        lastEntryId,
        overflow
      }
    }
  }
}
