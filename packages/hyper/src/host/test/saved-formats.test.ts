import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { expect, test } from 'vitest'
import { testTempRoot } from '../../test/temp-root.js'
import { DurableSessionStore, sessionStoreVersion } from '../session-store.js'

test.each([
  'v3-node',
  'v3-electron',
  'v4-portable',
  'corrupt-cell'
])('brings the %s release sample to the current version and reads it back', async sample => {
  const folder = mkdtempSync(join(testTempRoot(), 'hyper-format-sample-'))
  const target = join(folder, 'session.sqlite')
  copyFileSync(
    new URL(
      `./fixtures/saved-formats/${sample}/session.sqlite`,
      import.meta.url
    ),
    target
  )
  const rows = () => {
    const db = new DatabaseSync(target, { readOnly: true })
    try {
      return db
        .prepare('SELECT position, value FROM history ORDER BY position')
        .all()
    } finally {
      db.close()
    }
  }
  const before = rows()
  try {
    expect(() => DurableSessionStore.open(folder)).toThrow(
      'has not been brought up to version'
    )
    if (sample === 'v3-electron' && serialize(null)[1] === 15) {
      expect(() => DurableSessionStore.open(folder, { migrate: true })).toThrow(
        'V8 wire format 16'
      )
      return
    }
    const store = DurableSessionStore.open(folder, { migrate: true })
    try {
      expect(store.snapshotState().resume).toEqual({
        vendorSessionId: 'stand-in-conversation'
      })
      expect(store.state().settled).toMatchObject([
        { body: { text: 'kept body' } }
      ])
      expect(await store.ledger.getCommand('sample-write')).toMatchObject({
        writes: [{ bytes: Uint8Array.of(0, 127, 255) }]
      })
      expect(store.history(false)).toMatchObject([
        { change: { id: 'sample-start' } },
        { batch: { display: [{ key: 'turn-end' }], raw: [] } },
        { change: { id: 'sample-later' } }
      ])
      expect(store.history()[1]).toMatchObject(
        sample === 'corrupt-cell'
          ? {
              batch: { raw: [] },
              decodeIssues: [
                { part: 'raw', raw: { encoding: 'base64', bytes: '/xA=' } }
              ]
            }
          : { batch: { raw: [{ frame: { text: 'stand-in reply' } }] } }
      )
    } finally {
      store.close()
    }
    // Rows with nothing in the old send shape keep their exact bytes.
    expect(rows()).toEqual(before)
    const db = new DatabaseSync(target, { readOnly: true })
    try {
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({
        user_version: sessionStoreVersion
      })
    } finally {
      db.close()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a store newer than this build is refused', () => {
  const folder = mkdtempSync(join(testTempRoot(), 'hyper-format-newer-'))
  const target = join(folder, 'session.sqlite')
  copyFileSync(
    new URL('./fixtures/saved-formats/v3-node/session.sqlite', import.meta.url),
    target
  )
  const db = new DatabaseSync(target)
  try {
    db.exec(`PRAGMA user_version = ${sessionStoreVersion + 1}`)
    expect(() => DurableSessionStore.open(folder, { migrate: true })).toThrow(
      `This build reads version ${sessionStoreVersion}.`
    )
    db.exec('PRAGMA user_version = 2')
    expect(() => DurableSessionStore.open(folder, { migrate: true })).toThrow(
      'This build can migrate store version 3 or newer.'
    )
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
