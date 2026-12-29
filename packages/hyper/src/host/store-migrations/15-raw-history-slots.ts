import type { StoreStep } from './index.js'

// A null value marks a row that must use the raw decoder. A raw replacement
// must invalidate both legacy metadata and any keys in the display envelope.
export const rawHistorySlotSchema = `
  CREATE TABLE IF NOT EXISTS history_raw_slots (
    position INTEGER PRIMARY KEY,
    keys BLOB
  );
  CREATE TABLE IF NOT EXISTS history_raw_slots_progress (
    id INTEGER PRIMARY KEY,
    position INTEGER NOT NULL,
    rewrite TEXT
  );
  CREATE TRIGGER IF NOT EXISTS history_raw_slots_update AFTER UPDATE ON history_raw
  BEGIN
    INSERT OR REPLACE INTO history_raw_slots VALUES (OLD.position, NULL);
    INSERT OR REPLACE INTO history_raw_slots
      SELECT NEW.position, NULL WHERE OLD.position != NEW.position;
  END;
  CREATE TRIGGER IF NOT EXISTS history_raw_slots_insert AFTER INSERT ON history_raw
  WHEN EXISTS (SELECT 1 FROM history WHERE position = NEW.position)
  BEGIN
    INSERT OR REPLACE INTO history_raw_slots VALUES (NEW.position, NULL);
  END;
  CREATE TRIGGER IF NOT EXISTS history_raw_slots_delete AFTER DELETE ON history_raw
  BEGIN DELETE FROM history_raw_slots WHERE position = OLD.position; END;
`

export const rawHistorySlots: StoreStep = {
  from: [14],
  to: 15,
  name: 'raw-history-slots',
  run: db => db.exec(rawHistorySlotSchema)
}
