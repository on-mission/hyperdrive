import type { StoreStep } from './index.js'

/** Opt-in until referenced forks are integrated. */
export const retainedHistoryVersion = 16

/** A preimage keeps the first version seen by a pin, including missing rows. */
const rowPreimage = (at: string) => `
  INSERT INTO retained_row
  SELECT pin.id, ${at}, h.binding, h.source, h.seq, h.value, r.value, r.codec
  FROM retained_pin pin
  LEFT JOIN history h ON h.position = ${at}
  LEFT JOIN history_raw r ON r.position = ${at}
  WHERE ${at} BETWEEN pin.first AND pin.last
  ON CONFLICT(pin, position) DO NOTHING;
`

const rowTriggers = ['history', 'history_raw'].flatMap(table => [
  `CREATE TRIGGER retain_${table}_before_insert BEFORE INSERT ON ${table}
     BEGIN ${rowPreimage('NEW.position')} END;`,
  `CREATE TRIGGER retain_${table}_before_update BEFORE UPDATE ON ${table}
     BEGIN ${rowPreimage('OLD.position')} ${rowPreimage('NEW.position')} END;`,
  `CREATE TRIGGER retain_${table}_before_delete BEFORE DELETE ON ${table}
     BEGIN ${rowPreimage('OLD.position')} END;`
])

/** Pins interpret saved resume and synthetic rows using their original metadata. */
const metadataTables = [
  { table: 'bindings', key: 'id', columns: ['value', 'archived_resume'] },
  { table: 'replacements', key: 'id', columns: ['value', 'NULL'] },
  {
    table: 'promotion',
    key: 'incarnation',
    columns: ['history_base', 'has_messages']
  }
]

const metadataTriggers = metadataTables.flatMap(({ table, key, columns }) => {
  const save = (row: 'NEW' | 'OLD') => `
    INSERT INTO retained_metadata
    SELECT pin.id, '${table}', ${row}.${key}, ${columns.map(column => (column === 'NULL' ? column : `m.${column}`)).join(', ')}
    FROM retained_pin pin
    LEFT JOIN ${table} m ON m.${key} = ${row}.${key}
    WHERE true
    ON CONFLICT(pin, kind, key) DO NOTHING;
  `
  return [
    `CREATE TRIGGER retain_${table}_before_insert BEFORE INSERT ON ${table}
       BEGIN ${save('NEW')} END;`,
    `CREATE TRIGGER retain_${table}_before_update BEFORE UPDATE ON ${table}
       BEGIN ${save('OLD')} ${save('NEW')} END;`,
    `CREATE TRIGGER retain_${table}_before_delete BEFORE DELETE ON ${table}
       BEGIN ${save('OLD')} END;`
  ]
})

export const retainedHistory: StoreStep = {
  to: retainedHistoryVersion,
  from: [15],
  name: 'retained-history',
  run: db => {
    db.exec(`
      CREATE TABLE retained_pin (
        id TEXT PRIMARY KEY,
        first INTEGER NOT NULL,
        last INTEGER NOT NULL,
        range BLOB NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE retained_row (
        pin TEXT NOT NULL, position INTEGER NOT NULL,
        binding TEXT, source TEXT, seq INTEGER, display BLOB, raw BLOB, codec INTEGER,
        PRIMARY KEY (pin, position)
      ) WITHOUT ROWID;
      CREATE TABLE retained_metadata (
        pin TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
        first, second,
        PRIMARY KEY (pin, kind, key)
      ) WITHOUT ROWID;
      CREATE TABLE retained_fork_receipt (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        operation TEXT NOT NULL,
        reservation BLOB NOT NULL
      );
      ${rowTriggers.join('\n')}
      ${metadataTriggers.join('\n')}
      CREATE TRIGGER retain_chunk_before_update BEFORE UPDATE ON raw_history_chunk
        WHEN EXISTS (SELECT 1 FROM retained_pin)
        BEGIN SELECT raise(ABORT, 'Raw chunks are in use by retained history'); END;
      CREATE TRIGGER retain_chunk_before_delete BEFORE DELETE ON raw_history_chunk
        WHEN EXISTS (SELECT 1 FROM retained_pin)
        BEGIN SELECT raise(ABORT, 'Raw chunks are in use by retained history'); END;
    `)
  }
}
