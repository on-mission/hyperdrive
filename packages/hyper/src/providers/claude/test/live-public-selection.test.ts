import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { createSessionManager } from '../../../manager/public.js'
import { claude } from '../index.js'
import { useBuiltWorker } from './built-worker.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'public selection reaches Claude at start and after a model change',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-claude-public-selection-'))
    await mkdir(join(root, 'providers'), { recursive: true })
    await symlink(
      required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
      join(root, 'providers', 'claude'),
      'dir'
    )
    const provider = claude({
      clientName: 'hyper-live-selection',
      executable: required(process.env['HYPER_CLAUDE_EXECUTABLE']),
      dataDirectory: root
    })
    useBuiltWorker(provider)
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [provider],
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY'])
    })
    let passed = false
    try {
      const { sessionId } = await manager.startSession({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: { permission: 'supervised' },
        folder: root,
        prompt: 'Say hi.'
      })
      const frames = async () => {
        const values: unknown[] = []
        await manager.read({ sessionId, raw: true }, entry => {
          if (entry.type === 'raw') values.push(entry.frame)
        })
        return values as Array<Record<string, unknown>>
      }
      await vi.waitFor(
        async () => {
          const all = await frames()
          expect(
            all.some(
              frame =>
                frame['kind'] === 'message' &&
                typeof frame['message'] === 'object' &&
                frame['message'] !== null &&
                (frame['message'] as Record<string, unknown>)['subtype'] ===
                  'init' &&
                (frame['message'] as Record<string, unknown>)[
                  'permissionMode'
                ] === 'default'
            )
          ).toBe(true)
          expect((await manager.getSession({ sessionId })).state).toBe('idle')
        },
        { timeout: 60_000 }
      )
      await manager.changeSelection({
        sessionId,
        model: 'claude-sonnet-5-5',
        settings: { permission: 'supervised' }
      })
      await vi.waitFor(
        async () => {
          const all = await frames()
          expect(
            all.some(
              frame =>
                frame['kind'] === 'control-result' &&
                typeof frame['id'] === 'string' &&
                frame['id'].startsWith('permission/') &&
                typeof frame['result'] === 'object' &&
                frame['result'] !== null &&
                (frame['result'] as Record<string, unknown>)['mode'] ===
                  'default'
            )
          ).toBe(true)
          for (const prefix of ['model/', 'flags/'])
            expect(
              all.some(
                frame =>
                  frame['kind'] === 'control-result' &&
                  typeof frame['id'] === 'string' &&
                  frame['id'].startsWith(prefix)
              )
            ).toBe(true)
          expect(
            all.filter(frame => frame['kind'] === 'control-error')
          ).toEqual([])
        },
        { timeout: 30_000 }
      )
      passed = true
    } finally {
      await manager.close()
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed public selection record retained: ${root}`)
    }
  },
  120_000
)
