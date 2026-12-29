import { access, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../manager/public.js'
import { claude } from '../index.js'
import { useBuiltWorker } from './built-worker.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'Stop really stops a Claude vendor turn and its command',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-claude-vendor-stop-'))
    await mkdir(join(root, 'providers'), { recursive: true })
    await symlink(
      required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
      join(root, 'providers', 'claude'),
      'dir'
    )
    const provider = claude({
      clientName: 'hyper-vendor-stop',
      executable: required(process.env['HYPER_CLAUDE_EXECUTABLE']),
      dataDirectory: root
    })
    useBuiltWorker(provider)
    const initial = provider.agent.fold.initial
    provider.agent.fold.initial = input =>
      initial({ ...input, settings: { ...input.settings, settingSources: [] } })
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [provider],
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY'])
    })
    const entries: PublicEntry[] = []
    try {
      const session = await manager.startSession({
        provider: 'claude',
        folder: root,
        model: 'claude-haiku-5-5',
        settings: { permission: 'full' },
        commandId: 'first',
        prompt: `Start a background Bash command \`sleep 3; printf READY\` using run_in_background true. Say WAIT immediately. When it finishes, run \`sleep 8; printf WAKEDONE > $join(root, 'marker')\` in foreground and then say WAKEFINISHED.`
      })
      const unsubscribe = await manager.subscribe(
        { ...session, after: null },
        entry => {
          entries.push(entry)
        }
      )
      await vi.waitFor(
        () => {
          expect(
            entries.some(
              e => e.type === 'turn.started' && e.startedBy?.kind === 'vendor'
            )
          ).toBe(true)
          expect(
            entries.some(
              e => e.type === 'tool.started' && e.input.includes('sleep 8')
            )
          ).toBe(true)
        },
        { timeout: 90000 }
      )
      const started = entries.find(
        e => e.type === 'turn.started' && e.startedBy?.kind === 'vendor'
      )
      expect(started?.type).toBe('turn.started')
      if (started?.type !== 'turn.started') throw Error('missing vendor turn')
      const view = await manager.getSession(session)
      expect(view.state).toBe('working')
      expect(view.activeTurnId).toBe(started.turnId)
      expect(await manager.stop({ ...session, commandId: 'stop' })).toBe(
        'stopped'
      )
      await vi.waitFor(
        () =>
          expect(entries).toContainEqual(
            expect.objectContaining({
              type: 'turn.completed',
              turnId: started.turnId,
              outcome: 'stopped'
            })
          ),
        { timeout: 15000 }
      )
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'tool.completed',
          turnId: started.turnId,
          status: 'stopped'
        })
      )
      await new Promise(resolve => setTimeout(resolve, 9000))
      await expect(access(join(root, 'marker'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      unsubscribe()
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  150000
)
