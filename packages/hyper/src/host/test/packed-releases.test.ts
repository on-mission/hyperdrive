import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { entrySequence } from '../../events/sequence.js'
import { MessageTailReleases } from '../message-tail-release.js'
import { MessageTailStore, releaseCoverageSlot } from '../message-tail-store.js'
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
  const entries = Array.from({ length: 200 }, (_, i) => ({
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
  let clock = 0
  let deleteMs = 20
  const now = vi.spyOn(performance, 'now').mockImplementation(() => {
    clock += deleteMs
    return clock
  })
  const reopened = new MessageTailReleases(db, 'message_tail_')
  const store = new MessageTailStore(db)
  try {
    expect(new MessageTailStore(db).retireLegacyReleases()).toMatchObject({
      slot: 0,
      chunks: 1,
      commitMs: expect.any(Number)
    })
    expect(reopened.through('epoch')).toBeUndefined()
    expect(reopened.before('notice', false, Infinity, 200)).toHaveLength(168)
    deleteMs = 5
    expect(store.retireLegacyReleases()).toMatchObject({ slot: 0, chunks: 3 })
    expect(reopened.before('notice', false, Infinity, 200)).toHaveLength(72)
  } finally {
    now.mockRestore()
  }
  while (store.retireLegacyReleases()) {}
  expect(reopened.before('notice', false, Infinity, 1)).toEqual([])
  reopened.publish(publication)
  expect(reopened.through('epoch')).toBe(publication.through)
  expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(15)
})

test('packed schema setup finishes a partial layout without publishing coverage', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`
    PRAGMA user_version = 15;
    CREATE TABLE message_tail_packed_v1_head (
      id INTEGER PRIMARY KEY, value BLOB NOT NULL
    );
  `)
  const store = new MessageTailStore(db, releaseCoverageSlot)
  expect(store.releases().through('epoch')).toBeUndefined()
  expect(store.initializePackedSchema(() => {})).toBeDefined()

  const reopened = new MessageTailStore(db, releaseCoverageSlot)
  expect(
    reopened.initializePackedSchema(() => {
      throw new Error('The new schema should not be written again.')
    })
  ).toBeUndefined()
  expect(reopened.releases().through('epoch')).toBeUndefined()
  reopened.releases().publish({ epoch: 'epoch', through: 10, entries: [] })
  expect(reopened.releases().through('epoch')).toBe(10)
  expect(db.prepare('PRAGMA user_version').get()?.['user_version']).toBe(15)
})
