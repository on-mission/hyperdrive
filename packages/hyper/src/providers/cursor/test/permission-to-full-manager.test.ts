import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createId } from '../../../events/id.js'
import type { SharedEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { testTempRoot } from '../../../test/temp-root.js'
import { builtCursor } from './live-host.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

const keeperBinary =
  process.env['HYPER_KEEPER_BINARY'] ?? inject('hyperKeeperBinary')

const shellApprovals = (entries: SharedEntry[]) =>
  entries.filter(
    (entry): entry is Extract<SharedEntry, { type: 'approval.requested' }> =>
      entry.type === 'approval.requested' &&
      entry.request !== null &&
      typeof entry.request === 'object' &&
      !Array.isArray(entry.request) &&
      (entry.request as { kind?: string }).kind === 'shell'
  )

const withTrimmedEnv = async <T>(run: () => Promise<T>): Promise<T> => {
  const saved = { ...process.env }
  const keep: Record<string, string | undefined> = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    USER: process.env['USER'],
    TMPDIR: process.env['TMPDIR'],
    TEMP: process.env['TEMP'],
    TMP: process.env['TMP'],
    SystemRoot: process.env['SystemRoot'],
    USERPROFILE: process.env['USERPROFILE'],
    HYPER_KEEPER_BINARY: process.env['HYPER_KEEPER_BINARY'],
    HYPER_KEEPER_TEST_BINARY: process.env['HYPER_KEEPER_TEST_BINARY']
  }
  for (const key of Object.keys(process.env)) delete process.env[key]
  for (const [key, value] of Object.entries(keep))
    if (value !== undefined) process.env[key] = value
  try {
    return await run()
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

test.skipIf(keeperBinary === null)(
  'accept-edits then full runs shell without Hyper approvals',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    await withTrimmedEnv(async () => {
      const root = await mkdtemp(join(testTempRoot(), 'cursor-perm-to-full-'))
      const dataDirectory = join(root, 'data')
      const providerDirectory = join(dataDirectory, 'providers', 'cursor')
      await mkdir(providerDirectory, { recursive: true })
      await writeSdkStandIn(providerDirectory)
      const folder = join(root, 'work')
      await mkdir(folder, { recursive: true })
      const provider = builtCursor({ clientName: 'hyper-test', dataDirectory })
      const manager = await createSessionManager({
        dataDirectory,
        keeperBinary,
        providers: [provider]
      })
      try {
        const { sessionId } = await manager.startSession({
          provider: provider.id,
          folder,
          model: 'grok-4.7',
          settings: { permission: 'accept-edits' },
          commandId: createId(),
          prompt: 'setup'
        })
        await vi.waitFor(
          async () => {
            expect((await manager.getSession({ sessionId })).state).toBe('idle')
          },
          { timeout: 120_000, interval: 500 }
        )
        await vi.waitFor(
          async () => {
            try {
              await manager.changeSelection({
                sessionId,
                model: 'grok-4.7',
                settings: { permission: 'full' }
              })
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error)
              if (message.includes('when the session is idle'))
                throw new Error('session-not-idle-yet')
              throw error
            }
          },
          { timeout: 60_000, interval: 500 }
        )
        await vi.waitFor(
          async () => {
            expect((await manager.getSession({ sessionId })).state).toBe('idle')
          },
          { timeout: 120_000, interval: 500 }
        )
        expect(
          (await manager.getSession({ sessionId })).settings?.['permission']
        ).toBe('full')
        await manager.send({
          queue: false,
          sessionId,
          commandId: createId(),
          prompt: 'Reply DONE.'
        })
        await vi.waitFor(
          async () => {
            const entries: SharedEntry[] = []
            await manager.read({ sessionId }, entry => {
              entries.push(entry)
            })
            expect(entries.some(entry => entry.type === 'turn.completed')).toBe(
              true
            )
          },
          { timeout: 120_000, interval: 500 }
        )
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        expect(shellApprovals(entries).length).toBe(0)
      } finally {
        await manager.close().catch(() => undefined)
        await provider.close?.()
        await rm(root, { recursive: true, force: true })
      }
    })
  },
  600_000
)
