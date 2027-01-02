import { historyBatchThrough } from '../conversation/history.js'
import type { JsonValue } from '../events/values.js'
import type { RetainedForkRange } from './fork-retention.js'
import type { DurableSessionStore, HistoryEntry } from './session-store.js'

export type RetainedForkPart<Body extends JsonValue> =
  | {
      readonly kind: 'range'
      readonly pin: string
      readonly range: RetainedForkRange
      readonly bindings: ReturnType<DurableSessionStore<Body>['savedBindings']>
    }
  | { readonly kind: 'marker'; readonly row: HistoryEntry<Body> }

/**
 * Internal streaming equivalent of staging copied seed rows. The caller
 * owns the physical reader lease for each yielded page. A descendant may
 * reference the same physical pin, even after its store has been rewritten.
 */
export function* readRetainedFork<Body extends JsonValue>(
  parts: readonly RetainedForkPart<Body>[],
  open: (storeId: string) => {
    store: DurableSessionStore<Body>
    close: () => void
  },
  raw: boolean,
  pageRows = 64
): Generator<readonly HistoryEntry<Body>[]> {
  let position = 0
  for (const part of parts) {
    if (part.kind === 'marker') {
      yield [{ ...part.row, cursor: { entry: ++position, eventIndex: null } }]
      continue
    }
    const { range, pin, bindings } = part
    if (position !== range.base)
      throw new Error('The retained prefix no longer matches its logical base.')
    const lease = open(range.storeId)
    try {
      let after = range.first - 1
      const last = range.through?.entry ?? range.last
      while (after < last) {
        const page = lease.store.retainedHistoryPage(
          pin,
          after,
          last,
          pageRows,
          raw,
          bindings
        )
        if (page.length === 0) break
        after = page.at(-1)!.cursor.entry
        yield page.map(row => {
          const cutoff = range.through
          const saved =
            row.type === 'batch' &&
            cutoff !== undefined &&
            row.cursor.entry === cutoff.entry &&
            cutoff.eventIndex !== null
              ? {
                  ...row,
                  batch: historyBatchThrough(row.batch, cutoff.eventIndex)
                }
              : row
          return { ...saved, cursor: { entry: ++position, eventIndex: null } }
        })
      }
    } finally {
      lease.close()
    }
  }
}
