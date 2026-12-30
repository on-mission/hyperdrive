import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test } from 'vitest'
import { entrySequence } from '../../events/sequence.js'
import { MessageTailReleases } from '../message-tail-release.js'
import { MessageTailStore, releaseCoverageSlot } from '../message-tail-store.js'
import { initializePackedReleaseSchema } from '../packed-release-schema.js'
import { PackedReleases } from '../packed-releases.js'

test('packed directories seek past unrelated blocks and use canonical mid-row positions', () => {
  using db = new DatabaseSync(':memory:')
  const index = new PackedReleases(db, 'packed_')
  index.ensure()
  const block = Array.from({ length: 298 }, (_, i) => ({
    seq: entrySequence(8, i)!,
    type: 'notice' as const,
    visible: i % 5 === 0,
    mode: 'replay' as const,
    checkpoint: 7,
    provider: null,
    value: null
  }))
  for (let i = 0; i < block.length; i += 37) index.write(block.slice(i, i + 37))
  const before = entrySequence(8, 198)!
  expect(index.before('notice', false, before, 4).map(row => row.seq)).toEqual(
    [195, 190, 185, 180].map(i => entrySequence(8, i))
  )
  expect(index.before('notice', true, before, 4).map(row => row.seq)).toEqual(
    [197, 196, 195, 194].map(i => entrySequence(8, i))
  )
  expect(index.before('usage', false, before, 4)).toEqual([])
  expect(index.hasNewer('notice', false, before, entrySequence(8, 200)!)).toBe(
    true
  )
  expect(index.hasNewer('notice', false, before, entrySequence(8, 199)!)).toBe(
    false
  )
  const plan = db
    .prepare(`
    EXPLAIN QUERY PLAN SELECT seq FROM packed_release
    WHERE type = 'usage' AND first_visible < 134217728
    ORDER BY first_visible DESC LIMIT 1
  `)
    .get()
  expect(plan?.['detail']).toContain('packed_release_visible')
})

test('legacy coverage becomes cold atomically when packed retirement begins', () => {
  using db = new DatabaseSync(':memory:')
  db.exec('PRAGMA user_version=15')
  const old = new MessageTailReleases(db, 'message_tail_')
  const packed = new PackedReleases(db, 'message_tail_packed_v1_')
  old.ensure()
  packed.ensure()
  const entries = Array.from({ length: 100 }, (_, i) => ({
    seq: entrySequence(8, i)!,
    type: 'notice' as const,
    visible: true,
    mode: 'replay' as const,
    checkpoint: 7,
    provider: null,
    value: null
  }))
  const publication = { epoch: 'epoch', through: entries.at(-1)!.seq, entries }
  old.publish(publication)
  packed.publish(publication)
  expect(old.through('epoch')).toBe(publication.through)
  expect(old.before('notice', false, Infinity, 1)).toHaveLength(1)
  expect(new MessageTailStore(db).retireLegacyReleases()).toBe(true)
  const reopened = new MessageTailReleases(db, 'message_tail_')
  expect(reopened.through('epoch')).toBeUndefined()
  expect(reopened.before('notice', false, Infinity, 100)).toHaveLength(68)
  const store = new MessageTailStore(db)
  while (store.retireLegacyReleases()) {}
  expect(reopened.before('notice', false, Infinity, 1)).toEqual([])
  reopened.publish(publication)
  expect(reopened.through('epoch')).toBe(publication.through)
  expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(15)
})

test('the schema worker finishes an older partial setup without publishing coverage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-packed-schema-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'session.sqlite')
  {
    using db = new DatabaseSync(file)
    db.exec(`
      PRAGMA user_version = 15;
      CREATE TABLE message_tail_packed_v1_head (id INTEGER PRIMARY KEY, value BLOB NOT NULL);
    `)
    expect(
      new MessageTailStore(db, releaseCoverageSlot).hasPackedSchema()
    ).toBe(false)
  }
  await initializePackedReleaseSchema(file)

  using db = new DatabaseSync(file)
  const reopened = new MessageTailStore(db, releaseCoverageSlot)
  expect(reopened.hasPackedSchema()).toBe(true)
  expect(reopened.releases().through('epoch')).toBeUndefined()
  reopened.releases().publish({ epoch: 'epoch', through: 10, entries: [] })
  expect(reopened.releases().through('epoch')).toBe(10)
  expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(15)
})

test('the detached schema worker gives an existing SQLite writer priority', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-packed-schema-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'session.sqlite')
  using db = new DatabaseSync(file)
  db.exec('BEGIN IMMEDIATE')
  try {
    await expect(initializePackedReleaseSchema(file)).rejects.toThrow(
      /database is locked/
    )
    expect(
      new MessageTailStore(db, releaseCoverageSlot).hasPackedSchema()
    ).toBe(false)
  } finally {
    db.exec('ROLLBACK')
  }
  await initializePackedReleaseSchema(file)
  expect(new MessageTailStore(db, releaseCoverageSlot).hasPackedSchema()).toBe(
    true
  )
})
