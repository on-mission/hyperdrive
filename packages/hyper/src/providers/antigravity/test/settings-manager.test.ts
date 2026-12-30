import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { antigravity } from '../index.js'

vi.mock('../history.js', () => ({
  readAntigravityHistory: async () => ({
    records: [],
    sources: [
      {
        provider: 'antigravity',
        folders: ['Antigravity local history'],
        found: true,
        unlistedFolders: 0,
        files: 1,
        filesSkipped: 0,
        filesFromCache: 0,
        unreadableFiles: 0,
        failedFiles: 0,
        records: 0,
        duplicates: 0,
        malformed: 0,
        pending: 0,
        earliestAt: null,
        durationMs: 0
      }
    ]
  })
}))

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

/** Through the keeper: agy takes the model and refuses the mode; the view shows what was applied. */
it('a model change agy takes, with its mode refused, shows the model applied and the mode kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-settings-'))
  const path = nodeStandIn(join(dir, 'agy'), { entry: standIn })
  const previous = process.env['STAND_IN_REFUSE_MODE']
  process.env['STAND_IN_REFUSE_MODE'] = 'plan'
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
      settings: {
        effort: 'medium',
        permission: 'accept-edits',
        interaction: 'default'
      },
      commandId: 'first',
      prompt: 'Reply with only ONE.'
    })
    await expect(
      manager.changeSelection({
        sessionId,
        model: 'gemini-4-carbon',
        settings: {
          effort: 'low',
          permission: 'accept-edits',
          interaction: 'plan'
        }
      } as never)
    ).rejects.toMatchObject({
      kind: 'other',
      message: 'session/set_mode refused by the stand-in.',
      provider: 'antigravity',
      raw: expect.objectContaining({
        message: 'session/set_mode refused by the stand-in.'
      })
    })
    const applied = await manager.getSession({ sessionId })
    // What agy confirmed: the model and effort, with the mode it refused left as it was.
    expect(applied.settings).toMatchObject({
      effort: 'low',
      permission: 'accept-edits',
      interaction: 'default'
    })
  } finally {
    await manager.close()
    if (previous === undefined) delete process.env['STAND_IN_REFUSE_MODE']
    else process.env['STAND_IN_REFUSE_MODE'] = previous
  }
}, 60_000)
