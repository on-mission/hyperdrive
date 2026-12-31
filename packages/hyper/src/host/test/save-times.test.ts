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
  for (const [lock, write, commit] of [
    [1, 2, 900],
    [400, 3, 4]
  ] as const) {
    const save = times.start()
    now += lock
    save.phase('lock')
    now += write
    save.phase('write')
    now += commit
    save.phase('commit')
    save.end()
  }
  expect(times.writeDiagnostics()).toBe(
    'indexSaves=2 indexSaveMs=lock:401.0,write:5.0,commit:904.0 longestIndexSaveMs=lock:1.0,write:2.0,commit:900.0'
  )
})

test('an index save counts a failed wait for the lock as lock time', () => {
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
  store.saveTimes = createSaveTimes()
  store.ensure()
  holder.exec('BEGIN IMMEDIATE')
  expect(() => store.invalidate()).toThrow('database is locked')
  holder.exec('ROLLBACK')
  const lock = /longestIndexSaveMs=lock:([\d.]+),write:0\.0,commit:0\.0$/.exec(
    store.saveTimes.writeDiagnostics()
  )
  expect(Number(lock?.[1])).toBeGreaterThanOrEqual(50)
})
