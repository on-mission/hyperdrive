import type { StoreStep } from './index.js'

/** Opt-in until referenced forks are integrated. */
export const retainedHistoryVersion = 16

export const retainedHistory: StoreStep = {
  to: retainedHistoryVersion,
  from: [15],
  name: 'retained-history',
  run: db => {
    db.exec(`
      CREATE TABLE retained_fork_receipt (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        operation TEXT NOT NULL,
        reservation BLOB NOT NULL
      );
    `)
  }
}
