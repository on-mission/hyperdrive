import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { antigravity } from '../index.js'

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

/** A launchable `agy` that runs the offline stand-in with this Node. */
const standInExecutable = (dir: string): string => {
  const path = join(dir, 'agy')
  writeFileSync(
    path,
    `#!/bin/sh\nexec '${process.execPath}' '${standIn}' "$@"\n`
  )
  chmodSync(path, 0o755)
  return path
}

it('one prompt runs a turn through the session manager and returns its text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-prompt-'))
  const manager = await createSessionManager({
    dataDirectory: dir,
    providers: [
      antigravity({
        clientName: 'Hyper test',
        executable: standInExecutable(dir)
      })
    ],
    keeperBinary: keeper!
  })
  try {
    const { sessionId } = await manager.startSession({
      provider: 'antigravity',
      folder: dir,
      model: 'gemini-4-carbon',
      settings: { effort: 'medium' },
      commandId: 'hello',
      text: 'hi there'
    })
    const entries: { type: string; [field: string]: unknown }[] = []
    const done = Promise.withResolvers<void>()
    const unsubscribe = await manager.subscribe(
      { sessionId, after: null },
      entry => {
        entries.push(entry as never)
        if (entry.type === 'turn.completed') done.resolve()
      }
    )
    await done.promise
    unsubscribe()
    const completed = entries.find(entry => entry.type === 'text.completed')
    expect(completed).toMatchObject({ text: 'stand-in reply to: hi there' })
    expect(
      entries.find(entry => entry.type === 'turn.completed')
    ).toMatchObject({
      outcome: 'completed'
    })
  } finally {
    await manager.close()
  }
}, 60_000)
