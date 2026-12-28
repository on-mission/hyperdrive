import type { StoreStep } from './index.js'

export const messageTailSchema = `
  CREATE TABLE IF NOT EXISTS message_tail_head (id INTEGER PRIMARY KEY, value BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS message_tail_open (id INTEGER PRIMARY KEY, version TEXT NOT NULL, value BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS message_tail_checkpoint (
    cursor INTEGER PRIMARY KEY, messages INTEGER NOT NULL, value BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS message_tail_checkpoint_count
    ON message_tail_checkpoint (messages, cursor);
  CREATE TABLE IF NOT EXISTS message_tail_message (
    number INTEGER PRIMARY KEY, id TEXT NOT NULL, type TEXT NOT NULL,
    page INTEGER NOT NULL, entry INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS message_tail_message_id ON message_tail_message (id, number);
  CREATE INDEX IF NOT EXISTS message_tail_message_type ON message_tail_message (type, number);
`

// This step only creates empty tables. The first message read prepares them.
export const messageTail: StoreStep = {
  to: 12,
  from: [11],
  name: 'message-tail',
  run: db => db.exec(messageTailSchema)
}
