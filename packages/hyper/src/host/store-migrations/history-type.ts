/**
 * Where each saved entry's type sits, so a typed read can decode those rows
 * and skip the rest. `offset` is the display index in a batch, the raw-frame
 * index for a raw frame, or -1 for a change. The mark is the last position
 * filled contiguously from the start. Rows after it are filled by the first
 * typed read, not at open.
 */
export const historyTypeSchema = `
  CREATE TABLE IF NOT EXISTS history_type (
    type TEXT NOT NULL,
    position INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    PRIMARY KEY (type, position, offset)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS history_type_mark (position INTEGER NOT NULL);
  INSERT INTO history_type_mark
    SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM history_type_mark);
`
