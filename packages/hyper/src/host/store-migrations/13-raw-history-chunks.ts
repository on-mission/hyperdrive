import type { StoreStep } from './index.js'

export const rawHistoryChunkSchema = `
  CREATE TABLE IF NOT EXISTS raw_history_chunk (
    id INTEGER PRIMARY KEY, digest BLOB NOT NULL, value BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS raw_history_chunk_digest ON raw_history_chunk(digest);
`

// Existing rows get the literal codec without a scan or rewrite.
export const rawHistoryChunks: StoreStep = {
  to: 13,
  from: [12],
  name: 'raw-history-chunks',
  run: db => {
    const columns = db.prepare('PRAGMA table_info(history_raw)').all()
    if (!columns.some(column => column['name'] === 'codec'))
      db.exec(
        'ALTER TABLE history_raw ADD COLUMN codec INTEGER NOT NULL DEFAULT 0'
      )
    db.exec(rawHistoryChunkSchema)
  }
}
