import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { z } from 'zod'
import type { SharedEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { codex } from '../index.js'

test
  .skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')
  .each(['full', 'supervised'] as const)(
  'live %s changes app tools in the same Codex thread',
  async permission => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-codex-host-tools-'))
    const calls: string[] = []
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [
        codex({ clientName: 'Hyper tools test', dataDirectory: root })
      ],
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      ),
      hostTools: {
        name: 'hyper_test_tools',
        helpers: 'allow',
        tools: [
          {
            name: 'alpha_code',
            description: 'Returns ALPHA_7731.',
            input: z.object({})
          },
          {
            name: 'beta_code',
            description: 'Returns BETA_4410.',
            input: z.object({})
          }
        ],
        call: async ({ tool }) => {
          calls.push(tool)
          return { text: tool === 'alpha_code' ? 'ALPHA_7731' : 'BETA_4410' }
        }
      }
    })
    try {
      const session = await manager.startSession({
        provider: 'codex',
        folder: root,
        model: 'gpt-6.1-terra',
        settings: { permission },
        hostTools: ['alpha_code'],
        prompt:
          'Remember the word PAPAYA. Call alpha_code once and report its result.',
        commandId: 'first'
      })
      const rows = async () => {
        const out: SharedEntry[] = []
        await manager.read(session, e => {
          out.push(e)
        })
        return out
      }
      await vi.waitFor(
        async () =>
          expect(
            (await rows()).filter(x => x.type === 'turn.completed')
          ).toHaveLength(1),
        { timeout: 60000 }
      )
      const before = await manager.getSession(session)
      expect(before.vendorSessionId).toBeTruthy()
      expect(
        await manager.setHostTools({ ...session, hostTools: ['beta_code'] })
      ).toMatchObject({ changed: true })
      const after = await manager.getSession(session)
      expect(after.vendorSessionId).toBe(before.vendorSessionId)
      await manager.send({
        queue: false,
        ...session,
        commandId: 'second',
        prompt:
          'Call beta_code once. Reply with its result, the word I asked you to remember, and whether alpha_code is available.'
      })
      await vi.waitFor(
        async () =>
          expect(
            (await rows()).filter(x => x.type === 'turn.completed')
          ).toHaveLength(2),
        { timeout: 60000 }
      )
      const all = await rows()
      const text = all
        .filter(x => x.type === 'text.completed')
        .map(x => x.text)
        .join('\n')
      expect(text).toContain('BETA_4410')
      expect(text.toLowerCase()).toContain('papaya')
      expect(calls).toEqual(['alpha_code', 'beta_code'])
      expect(all.filter(x => x.type === 'approval.requested')).toHaveLength(0)
      expect(
        all
          .filter(x => x.type === 'tool.started' && x.kind === 'host')
          .map(x => x.name)
      ).toEqual(['alpha_code', 'beta_code'])
      expect(all.filter(x => x.type === 'tool.completed')).toHaveLength(2)
    } finally {
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  180000
)

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'changes tools during a held call in the same turn',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-codex-mid-tools-'))
    const calls: string[] = []
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [
        codex({ clientName: 'Hyper tools test', dataDirectory: root })
      ],
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      ),
      hostTools: {
        name: 'hyper_test_tools',
        helpers: 'allow',
        tools: [
          {
            name: 'alpha_probe',
            description: 'Returns PINE.',
            input: z.object({})
          },
          {
            name: 'bravo_probe',
            description: 'Returns PINE.',
            input: z.object({})
          }
        ],
        call: async ({ tool }) => {
          calls.push(tool)
          if (tool === 'alpha_probe') await held
          return { text: 'PINE' }
        }
      }
    })
    try {
      const session = await manager.startSession({
        provider: 'codex',
        folder: root,
        model: 'gpt-6.1-terra',
        settings: { permission: 'full' },
        hostTools: ['alpha_probe'],
        prompt:
          'Call alpha_probe, then call bravo_probe, and report both results.',
        commandId: 'first'
      })
      await vi.waitFor(() => expect(calls).toContain('alpha_probe'), {
        timeout: 60000
      })
      expect(
        await manager.setHostTools({ ...session, hostTools: ['bravo_probe'] })
      ).toMatchObject({ changed: true })
      release()
      await vi.waitFor(
        async () => {
          const rows: SharedEntry[] = []
          await manager.read(session, x => {
            rows.push(x)
          })
          expect(rows.some(x => x.type === 'turn.completed')).toBe(true)
        },
        { timeout: 60000 }
      )
      expect(calls).toEqual(['alpha_probe', 'bravo_probe'])
    } finally {
      release()
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  180000
)
