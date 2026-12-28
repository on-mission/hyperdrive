import type { z } from 'zod'
import type { contextWindowSchema } from './catalogue.js'

/**
 * The context window each runnable model id has by default, reviewed by
 * hand and keyed by exact id: no family inference, and nothing copied back
 * from a turn's `usage.context.limit`. A row cites a public vendor page or
 * a figure the vendor itself reported in a real session on that id
 * (`observed`). Estimate rows record one basis: `siblings`, the figure
 * every observed id of that provider reported; `api-page`, the vendor's
 * published window for that exact id, only for a provider whose observed
 * sessions don't contradict its pages; or `siblings-min`, the smallest
 * observed figure on that provider's models of the same tier, for a
 * provider whose sessions get less than its pages state. Under-stating a
 * window is harmless; over-stating promises room the session doesn't have.
 * A vendor catalogue figure wins.
 */
export type ContextWindowRow = {
  tokens: number
  reviewedAt: string
} & (
  | { sourceUrl: string; observed?: never; basis?: never }
  | {
      sourceUrl?: never
      observed: { from: string; date: string }
      basis?: never
    }
  | {
      sourceUrl?: never
      observed?: never
      basis:
        | { kind: 'siblings'; ids: readonly string[] }
        | { kind: 'siblings-min'; tier: string; ids: readonly string[] }
        | { kind: 'api-page'; sourceUrl: string }
    }
)

type ContextWindowTable = Readonly<Record<string, ContextWindowRow>>

type CatalogueWindow = NonNullable<z.infer<typeof contextWindowSchema>>

/** A catalogue window read from Hyper's own table: never the vendor's. */
type TableWindow = Omit<CatalogueWindow, 'source'> & {
  source: Exclude<CatalogueWindow['source'], 'vendor'>
}

/** A model's own row: exact ids only, never one inherited from `Object`. */
const row = (table: ContextWindowTable, id: string): ContextWindowRow | null =>
  Object.hasOwn(table, id) ? (table[id] ?? null) : null

/**
 * The catalogue window a table row gives: `hyper` for an observed or
 * cited row, `estimate` for one with a recorded basis. Null when the id
 * has no row.
 */
const fromTable = (
  table: ContextWindowTable,
  id: string
): TableWindow | null => {
  const found = row(table, id)
  return found === null
    ? null
    : {
        tokens: found.tokens,
        source: found.basis === undefined ? 'hyper' : 'estimate'
      }
}

export const ContextWindow = { row, fromTable }
