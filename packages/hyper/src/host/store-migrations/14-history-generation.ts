import type { StoreStep } from './index.js'

const bump =
  'BEGIN UPDATE history_generation SET rewrite = lower(hex(randomblob(16))); END;'

/**
 * A store's identity and its most recent rewrite. Both are durable. The
 * initial rewrite is null so introducing an untouched segment preserves the
 * existing conversation epoch. The indexed max-position probes read one row.
 */
export const historyGenerationSchema = `
  CREATE TABLE IF NOT EXISTS history_generation (id TEXT NOT NULL, rewrite TEXT);
  INSERT INTO history_generation SELECT lower(hex(randomblob(16))), NULL WHERE NOT EXISTS (SELECT 1 FROM history_generation);
  ${['history', 'history_raw']
    .flatMap(table =>
      ['UPDATE', 'DELETE'].map(
        event =>
          `CREATE TRIGGER IF NOT EXISTS history_generation_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} ${bump}`
      )
    )
    .join('\n  ')}
  CREATE TRIGGER IF NOT EXISTS history_generation_history_insert BEFORE INSERT ON history
    WHEN NEW.position >= 0 AND NEW.position <= (SELECT max(position) FROM history) ${bump}
  CREATE TRIGGER IF NOT EXISTS history_generation_raw_insert BEFORE INSERT ON history_raw
    WHEN NEW.position <= (SELECT max(position) FROM history)
      OR NEW.position <= (SELECT max(position) FROM history_raw) ${bump}
`

export const historyGeneration: StoreStep = {
  from: [13],
  to: 14,
  name: 'history-generation',
  run: db => db.exec(historyGenerationSchema)
}
