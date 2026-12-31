import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { deserialize } from 'node:v8'
import { build } from 'esbuild'
import { expect, onTestFinished, test } from 'vitest'
import { createMessageTailSaver } from '../message-tail-save.js'
import { encodeSavedValue } from '../saved-value.js'

// A consumer ships Hyper as one file, with none of its modules next to it.
test.each([
  { bundled: 'as is', options: {} },
  { bundled: 'with names kept', options: { keepNames: true } },
  { bundled: 'minified', options: { minify: true } }
])('the checkpoint worker runs when Hyper is bundled $bundled', async ({
  options
}) => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-bundle-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'session.sqlite')
  const db = new DatabaseSync(file)
  db.exec(
    'CREATE TABLE history_raw (position INTEGER PRIMARY KEY, value BLOB, codec INTEGER)'
  )
  db.prepare('INSERT INTO history_raw VALUES (1, ?, 0)').run(
    encodeSavedValue([{ key: 'frame', at: 5, frame: { text: 'vendor' } }])
  )
  db.close()
  const entry = `
    import { createHash } from 'node:crypto'
    import { deserialize, serialize } from 'node:v8'
    import { createMessageTailSaver } from './message-tail-save.js'
    const pause = async () => {}
    const saver = createMessageTailSaver()
    try {
      const value = { list: [1, 'x'.repeat(40000)], map: new Map([['a', { b: 2 }]]) }
      const bytes = await saver.encode(value, pause)
      const decoded = await saver.decode(Uint8Array.from(bytes), pause, () => () => {})
      const id = 'event-' + createHash('sha256').update('life/raw/frame').digest('hex')
      const raw = await saver.encodeRaw(${JSON.stringify(file)}, 1, 0, 'life', { id })
      console.log(JSON.stringify({
        same: serialize(decoded).equals(serialize(value)),
        map: decoded.map.get('a'),
        raw: deserialize(raw)
      }))
    } finally {
      await saver.close()
    }
  `
  const output = await build({
    stdin: {
      contents: entry,
      resolveDir: join(import.meta.dirname, '..'),
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    ...options
  })
  const app = join(root, 'app.mjs')
  writeFileSync(app, output.outputFiles[0]!.contents)
  const run = spawnSync(process.execPath, [app], { encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  expect(JSON.parse(run.stdout)).toEqual({
    same: true,
    map: { b: 2 },
    raw: {
      id: expect.stringMatching(/^event-/),
      at: 5,
      frame: { text: 'vendor' }
    }
  })
})

test('the checkpoint worker waits for a write to finish before it reads a frame', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-locked-'))
  const file = join(root, 'session.sqlite')
  const db = new DatabaseSync(file)
  const saver = createMessageTailSaver()
  onTestFinished(async () => {
    await saver.close()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(
    'CREATE TABLE history_raw (position INTEGER PRIMARY KEY, value BLOB, codec INTEGER)'
  )
  db.prepare('INSERT INTO history_raw VALUES (1, ?, 0)').run(
    encodeSavedValue([{ key: 'frame', at: 5, frame: { text: 'vendor' } }])
  )
  const id = `event-${createHash('sha256').update('life/raw/frame').digest('hex')}`
  // The worker is running before the lock is taken, so its read meets it.
  await saver.encodeRaw(file, 1, 0, 'life', { id })
  db.exec('BEGIN EXCLUSIVE')
  db.prepare('INSERT INTO history_raw VALUES (2, ?, 0)').run(
    encodeSavedValue([{ key: 'frame', at: 6, frame: { text: 'later' } }])
  )
  const reading = saver.encodeRaw(file, 2, 0, 'life', { id })
  const settled = reading.then(
    () => 'read',
    error => String(error)
  )
  expect(await Promise.race([settled, setTimeout(100, 'waiting')])).toBe(
    'waiting'
  )
  db.exec('COMMIT')
  expect(deserialize(await reading)).toMatchObject({ at: 6 })
})
