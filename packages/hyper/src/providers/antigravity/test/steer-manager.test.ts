import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { antigravity } from '../index.js'

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

/** Through the keeper: a message while a turn runs is steered where agy steers, on a supported version. */
it.each([['1.6.0', 'steered']])(
  'agy %s: a message during a turn is %s',
  async (version, expected) => {
    const dir = mkdtempSync(join(tmpdir(), 'antigravity-steer-'))
    const path = join(dir, 'agy')
    writeFileSync(
      path,
      `#!/bin/sh\nexec '${process.execPath}' '${standIn}' "$@"\n`
    )
    chmodSync(path, 0o755)
    const previous = process.env['STAND_IN_VERSION']
    process.env['STAND_IN_VERSION'] = version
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
        commandId: 'held',
        text: 'HOLD this'
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.getSession({ sessionId })).activeTurnId
        ).not.toBeNull()
      )
      expect(
        await manager.send({
          queue: false,
          sessionId,
          commandId: 'more',
          text: 'and this'
        })
      ).toBe(expected)
    } finally {
      await manager.close()
      if (previous === undefined) delete process.env['STAND_IN_VERSION']
      else process.env['STAND_IN_VERSION'] = previous
    }
  },
  60_000
)
