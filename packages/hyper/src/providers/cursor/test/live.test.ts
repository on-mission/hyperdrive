import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { replies, until } from '../../../standard/fixture.js'
import { builtCursor, ensureCursorSdkInstalled } from './live-host.js'

test.skipIf(process.env['HYPER_CURSOR_LIVE'] !== '1')(
  'Cursor completes a tiny turn through createSessionManager',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-cursor-live-'))
    const dataDirectory = join(root, 'data')
    const folder = join(root, 'work')
    await mkdir(dataDirectory, { recursive: true })
    await mkdir(folder, { recursive: true })
    const provider = builtCursor({ clientName: 'hyper-live', dataDirectory })
    const manager = await createSessionManager({
      dataDirectory,
      ...(process.env['HYPER_KEEPER_BINARY'] === undefined
        ? {}
        : { keeperBinary: process.env['HYPER_KEEPER_BINARY'] }),
      providers: [provider]
    })
    try {
      await ensureCursorSdkInstalled(provider)
      const catalogue = await provider.models?.catalogue?.({
        signal: new AbortController().signal
      })
      const model =
        catalogue?.models.find(item => item.id === 'composer-2.5')?.id ??
        catalogue?.models[0]?.id
      if (model === undefined) throw new Error('No Cursor model available.')
      const { sessionId } = await manager.startSession({
        provider: provider.id,
        folder,
        model,
        settings: { permission: 'full' },
        commandId: 'hello',
        prompt: 'Reply with only BIRCH.'
      })
      const entries = await until(manager, sessionId, items =>
        items.some(item => item.type === 'turn.completed')
      )
      expect(replies(entries).toUpperCase()).toMatch(/BIRCH/)
    } finally {
      await manager.close()
      await provider.close?.()
      await rm(root, { recursive: true, force: true })
    }
  },
  600_000
)
