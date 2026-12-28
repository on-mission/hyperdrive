/**
 * The store's history version: a counter that every write able to change
 * what a read of the session returns raises, in the same transaction. SQLite
 * triggers raise it, so no write path, older code included, can miss it.
 * Derived tables (lookups, reader caches, the turn index) leave it alone.
 * A random salt per store tells a recreated store from the one before it.
 */
const watched = [
  'history',
  'history_raw',
  'bindings',
  'promotion',
  'replacements'
] as const

const bump = 'BEGIN UPDATE history_version SET value = value + 1; END;'

export const historyVersionSchema = `
  CREATE TABLE IF NOT EXISTS history_version (value INTEGER NOT NULL, salt TEXT NOT NULL);
  INSERT INTO history_version SELECT 0, lower(hex(randomblob(16))) WHERE NOT EXISTS (SELECT 1 FROM history_version);
  ${watched
    .flatMap(table =>
      ['INSERT', 'UPDATE', 'DELETE'].map(
        event =>
          `CREATE TRIGGER IF NOT EXISTS history_version_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} ${bump}`
      )
    )
    .join('\n  ')}
  CREATE TRIGGER IF NOT EXISTS history_version_state_resume AFTER UPDATE OF resume ON state WHEN OLD.resume IS NOT NEW.resume ${bump}
`
