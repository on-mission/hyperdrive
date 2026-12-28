import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { antigravity } from '../index.js'

/**
 * The user answers as soon as the question is shown, with no wait for the
 * request to open. The answer must be taken, not held until the turn ends.
 */

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

it('an answer sent the moment the question is shown is taken', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-answer-'))
  const path = join(dir, 'agy')
  writeFileSync(
    path,
    `#!/bin/sh\nexec '${process.execPath}' '${standIn}' "$@"\n`
  )
  chmodSync(path, 0o755)
  const manager = await createSessionManager({
    dataDirectory: dir,
    providers: [antigravity({ clientName: 'Hyper test', executable: path })],
    keeperBinary: keeper!
  })
  try {
    const { sessionId } = await manager.startSession({
      provider: 'antigravity',
      folder: dir,
      model: 'gemini-4-carbon',
      settings: { effort: 'medium' },
      commandId: 'ask',
      text: 'ASK Which color?'
    })
    const shown = Promise.withResolvers<void>()
    const unsubscribe = await manager.subscribe(
      { sessionId, after: null },
      entry => {
        if (entry.type === 'question') shown.resolve()
      }
    )
    await shown.promise
    const answer = manager.send({
      queue: false,
      sessionId,
      commandId: 'red',
      text: 'red'
    })
    const outcome = await Promise.race([
      answer,
      new Promise<string>(resolve => setTimeout(() => resolve('held'), 10_000))
    ])
    unsubscribe()
    expect(outcome).toBe('answered')
  } finally {
    await manager.close()
  }
}, 60_000)
