import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { historyGeneration } from '../store-migrations/14-history-generation.js'

test('a history generation changes on rewrites and stays stable on appends', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE history (position INTEGER PRIMARY KEY, value TEXT);
      CREATE TABLE history_raw (position INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO history VALUES (1, 'one'), (3, 'three');
    `)
    historyGeneration.run(db, { otherStores: [] })
    const generation = () =>
      db.prepare('SELECT * FROM history_generation').get()
    const initial = generation()
    expect(initial).toMatchObject({ id: expect.any(String), rewrite: null })

    db.exec(`
      INSERT INTO history_raw VALUES (4, 'raw-four');
      INSERT INTO history VALUES (4, 'four'), (5, 'five');
    `)
    expect(generation()).toEqual(initial)
    for (const write of [
      "INSERT INTO history VALUES (2, 'two')",
      "INSERT INTO history_raw VALUES (5, 'late raw')",
      "INSERT INTO history_raw VALUES (1, 'old raw')",
      "UPDATE history SET value = 'changed' WHERE position = 2",
      "UPDATE history_raw SET value = 'changed' WHERE position = 1",
      'DELETE FROM history WHERE position = 2',
      'DELETE FROM history_raw WHERE position = 1'
    ]) {
      const prior = generation()
      db.exec(write)
      expect(generation()).toMatchObject({
        id: initial?.['id'],
        rewrite: expect.any(String)
      })
      expect(generation()).not.toEqual(prior)
    }
  } finally {
    db.close()
  }
})
