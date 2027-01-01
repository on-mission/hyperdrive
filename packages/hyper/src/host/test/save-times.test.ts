import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test } from 'vitest'
import { MessageTailStore } from '../message-tail-store.js'
import { createSaveTimes } from '../save-times.js'

test('save times add up every save and keep the split of the longest', () => {
  let now = 0
  const times = createSaveTimes(() => now)
  for (const [lock, write, commit, slots] of [
    [1, 2, 900, 5],
    [400, 3, 4, 7]
  ] as const) {
    const save = times.start()
    now += lock
    save.phase('lock')
    now += write
    save.phase('write')
    now += commit
    save.phase('commit')
    save.end(slots)
  }
  expect(times.writeDiagnostics()).toBe(
    'indexSaves=2 indexSaveMs=lock:401.0,write:5.0,commit:904.0 longestIndexSaveMs=lock:1.0,write:2.0,commit:900.0 indexSaveRawSlots=12 longestIndexSaveRawSlots=5 indexSavesDerived=0 indexSavesSession=0 longestIndexSaveFile=none longestIndexSavePages=none'
  )
})

test('a save that fails on the lock keeps its time but counts no raw slots', () => {
  const directory = mkdtempSync(join(tmpdir(), 'save-times-'))
  const file = join(directory, 'index.sqlite')
  const holder = new DatabaseSync(file)
  const db = new DatabaseSync(file, { timeout: 60 })
  onTestFinished(() => {
    holder.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const store = new MessageTailStore(db)
  store.ensure()
  store.saveTimes = createSaveTimes()
  db.exec('CREATE TABLE history_raw_slots (position INTEGER PRIMARY KEY, keys)')
  const slots = [
    { position: 1, keys: null },
    { position: 2, keys: null }
  ]
  holder.exec('BEGIN IMMEDIATE')
  expect(() => store.stageRawSlots(slots)).toThrow('database is locked')
  holder.exec('ROLLBACK')
  const lock = /longestIndexSaveMs=lock:([\d.]+),write:0\.0,commit:0\.0 /.exec(
    store.saveTimes.writeDiagnostics()
  )
  expect(Number(lock?.[1])).toBeGreaterThanOrEqual(50)
  expect(store.saveTimes.writeDiagnostics()).toMatch(
    / indexSaveRawSlots=0 longestIndexSaveRawSlots=0 indexSavesDerived=0 indexSavesSession=0 longestIndexSaveFile=none longestIndexSavePages=none$/
  )
  store.stageRawSlots(slots)
  expect(store.saveTimes.writeDiagnostics()).toContain(' indexSaveRawSlots=2 ')
})

test('an index save counts the raw slots it writes', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  db.exec('CREATE TABLE history_raw_slots (position INTEGER PRIMARY KEY, keys)')
  const store = new MessageTailStore(db)
  store.saveTimes = createSaveTimes()
  store.ensure()
  store.stageRawSlots([
    { position: 1, keys: null },
    { position: 2, keys: null }
  ])
  expect(store.saveTimes.writeDiagnostics()).toContain('indexSaves=2 ')
  expect(store.saveTimes.writeDiagnostics()).toContain(' indexSaveRawSlots=2 ')
})

test('raw slots saved in the main store are timed as their own save', () => {
  const main = new DatabaseSync(':memory:')
  const tail = new DatabaseSync(':memory:')
  onTestFinished(() => {
    main.close()
    tail.close()
  })
  main.exec(
    'CREATE TABLE history_raw_slots (position INTEGER PRIMARY KEY, keys)'
  )
  const store = new MessageTailStore(main, undefined, tail)
  store.ensure()
  store.saveTimes = createSaveTimes()
  store.stageRawSlots([{ position: 1, keys: null }])
  expect(store.saveTimes.writeDiagnostics()).toContain('indexSaves=2 ')
  expect(store.saveTimes.writeDiagnostics()).toContain(' indexSaveRawSlots=1 ')
})

test('a save reports the file it wrote, and its pages before and after COMMIT', () => {
  let now = 0
  const times = createSaveTimes(() => now)
  const save = times.start()
  now += 2
  save.phase('lock')
  now += 3
  save.phase('write')
  now += 40
  save.phase('commit')
  save.end(0, { file: 'derived', pagesBefore: 7, pagesAfter: 9 })
  const small = times.start()
  small.phase('commit')
  small.end(0, { file: 'session', pagesBefore: 1, pagesAfter: 1 })
  expect(times.writeDiagnostics()).toContain(
    ' indexSavesDerived=1 indexSavesSession=1 longestIndexSaveFile=derived longestIndexSavePages=7->9'
  )
})

test('a page count that cannot be read does not fail the save, and is reported as unknown', () => {
  const directory = mkdtempSync(join(tmpdir(), 'save-times-'))
  const db = new DatabaseSync(join(directory, 'index.sqlite'))
  onTestFinished(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const store = new MessageTailStore(db)
  store.ensure()
  store.saveTimes = createSaveTimes()
  db.exec('CREATE TABLE history_raw_slots (position INTEGER PRIMARY KEY, keys)')
  // Every page read fails, before and after COMMIT.
  Object.defineProperty(store, 'pageCount', {
    value: () => {
      throw new Error('database is locked')
    }
  })
  store.stageRawSlots([
    { position: 1, keys: null },
    { position: 2, keys: null }
  ])
  expect(
    db.prepare('SELECT count(*) AS count FROM history_raw_slots').get()?.[
      'count'
    ]
  ).toBe(2)
  expect(store.saveTimes.writeDiagnostics()).toMatch(
    / indexSaveRawSlots=2 longestIndexSaveRawSlots=2 indexSavesDerived=0 indexSavesSession=1 longestIndexSaveFile=session longestIndexSavePages=\?->\?$/
  )
})
