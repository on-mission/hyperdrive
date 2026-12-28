import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { decodeSavedValue } from '../saved-value.js'
import { exists } from './values.js'

export type HistoryRepair = 'codex-tool-page' | 'grok-finished-tools'

export const providerBindings = (
  db: DatabaseSync,
  provider: string
): string[] =>
  exists(db, 'bindings')
    ? db
        .prepare('SELECT id, value FROM bindings')
        .all()
        .flatMap(row => {
          const value = decodeSavedValue(row['value'] as Uint8Array)
          return value !== null &&
            typeof value === 'object' &&
            'providerId' in value &&
            value.providerId === provider
            ? [String(row['id'])]
            : []
        })
    : []

export const deferHistoryRepair = (
  db: DatabaseSync,
  repair: HistoryRepair,
  through = 0
): void => {
  db.exec(
    'CREATE TABLE IF NOT EXISTS pending_history_repair (name TEXT PRIMARY KEY, through INTEGER NOT NULL, changed INTEGER NOT NULL DEFAULT 0)'
  )
  db.prepare(
    'INSERT OR IGNORE INTO pending_history_repair (name, through) VALUES (?, ?)'
  ).run(repair, through)
}

export const historyRepairBound = (
  db: DatabaseSync,
  repair: HistoryRepair
): number =>
  Number(
    db
      .prepare('SELECT through FROM pending_history_repair WHERE name = ?')
      .get(repair)?.['through'] ?? 0
  )

export const pendingHistoryRepairs = (
  db: DatabaseSync
): readonly HistoryRepair[] =>
  exists(db, 'pending_history_repair')
    ? db
        .prepare('SELECT name FROM pending_history_repair ORDER BY name')
        .all()
        .map(row => row['name'] as HistoryRepair)
    : []

export const finishHistoryRepair = (
  db: DatabaseSync,
  repair: HistoryRepair
): void => {
  db.prepare('DELETE FROM pending_history_repair WHERE name = ?').run(repair)
}

export const markHistoryRepairChanged = (
  db: DatabaseSync,
  repair: HistoryRepair
): void => {
  db.prepare(
    'UPDATE pending_history_repair SET changed = 1 WHERE name = ? AND changed = 0'
  ).run(repair)
}

export const changedHistoryRepair = (
  db: DatabaseSync,
  repair: HistoryRepair
): boolean =>
  db
    .prepare('SELECT changed FROM pending_history_repair WHERE name = ?')
    .get(repair)?.['changed'] === 1

/** Repair steps do not hold a SQLite transaction over a yield. */
export const runHistoryRepair = async (
  work: Generator<void, boolean>,
  signal?: AbortSignal
): Promise<boolean> => {
  let rows = 0
  let started = performance.now()
  try {
    for (;;) {
      signal?.throwIfAborted()
      const next = work.next()
      if (next.done) return next.value
      if (++rows >= 64 || performance.now() - started >= 10) {
        await setImmediate()
        rows = 0
        started = performance.now()
      }
    }
  } finally {
    work.return(false)
  }
}

/** Materialize one small batch, so a yield never holds a SQLite read lock. */
export function* repairRows(
  db: DatabaseSync,
  sql: string,
  bindings: readonly SQLInputValue[],
  after = 0
) {
  const statement = db.prepare(`${sql} ORDER BY position LIMIT 32`)
  for (;;) {
    const rows = statement.all(...bindings, after)
    if (rows.length === 0) return
    for (const row of rows) yield row
    after = Number(rows.at(-1)?.['position'])
  }
}
