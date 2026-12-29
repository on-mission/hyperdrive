import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createId } from '../../../events/id.js'
import type { SharedEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { testTempRoot } from '../../../test/temp-root.js'
import { registerCursorKeeperLaunch, workerLaunch } from '../launch.js'
import { sdkVersion } from '../sdk-install.js'
import { workerEnvironment } from '../worker-client.js'
import { builtCursor } from './live-host.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

const keeperBinary =
  process.env['HYPER_KEEPER_BINARY'] ?? inject('hyperKeeperBinary')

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

const downgradeToLegacySdkOnly = async (
  providerDirectory: string
): Promise<void> => {
  const legacyRoot = join(providerDirectory, 'sdk', '1.5.5')
  await cp(join(providerDirectory, 'sdk', sdkVersion), legacyRoot, {
    recursive: true
  })
  await writeFile(join(legacyRoot, 'complete'), '1.5.5', 'utf8')
  await rm(join(providerDirectory, 'sdk', sdkVersion), {
    recursive: true,
    force: true
  })
}

test.skipIf(keeperBinary === null)(
  'fresh accept-edits refuses to start on SDK 1.5.5 only',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    await withTrimmedEnv(async () => {
      const root = await mkdtemp(
        join(testTempRoot(), 'cursor-legacy-accept-edits-')
      )
      const dataDirectory = join(root, 'data')
      const providerDirectory = join(dataDirectory, 'providers', 'cursor')
      await mkdir(providerDirectory, { recursive: true })
      await writeSdkStandIn(providerDirectory)
      await downgradeToLegacySdkOnly(providerDirectory)
      const provider = builtCursor({ clientName: 'hyper-test', dataDirectory })
      const manager = await createSessionManager({
        dataDirectory,
        keeperBinary,
        providers: [provider]
      })
      const folder = join(root, 'work')
      await mkdir(folder, { recursive: true })
      try {
        await expect(
          manager.startSession({
            provider: provider.id,
            folder,
            model: 'grok-4.7',
            settings: { permission: 'accept-edits' },
            commandId: createId(),
            prompt: 'hi'
          })
        ).rejects.toMatchObject({
          message: expect.stringMatching(/1\.6\.1/)
        })
      } finally {
        await manager.close().catch(() => undefined)
        await provider.close?.()
        await rm(root, { recursive: true, force: true })
      }
    })
  },
  120_000
)

test.skipIf(keeperBinary === null)(
  'saved accept-edits session reports a failed send after cold reopen on SDK 1.5.5 only',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    await withTrimmedEnv(async () => {
      const root = await mkdtemp(
        join(testTempRoot(), 'cursor-legacy-accept-edits-saved-')
      )
      const dataDirectory = join(root, 'data')
      const providerDirectory = join(dataDirectory, 'providers', 'cursor')
      await mkdir(providerDirectory, { recursive: true })
      await writeSdkStandIn(providerDirectory)
      const folder = join(root, 'work')
      await mkdir(folder, { recursive: true })
      const wireWorker = join(root, 'wire-worker.cjs')
      await writeFile(
        wireWorker,
        `
const readline = require('node:readline')
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line)
  if (frame.kind === 'open')
    send({ kind: 'opened', agentId: 'legacy-saved-agent' })
  if (frame.kind === 'prompt' && frame.text !== 'busy')
  send({ kind: 'turn-finished', status: 'finished', error: null })
  if (frame.kind === 'end-work') send({ kind: 'work-ended' })
})
`
      )
      const provider = builtCursor({ clientName: 'hyper-test', dataDirectory })
      registerCursorKeeperLaunch(provider, async () => ({
        nodePath: process.execPath,
        workerPath: wireWorker,
        sdkDirectory: providerDirectory,
        env: workerEnvironment()
      }))
      let manager = await createSessionManager({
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
          prompt: 'first'
        })
        await vi.waitFor(
          async () => {
            expect((await manager.getSession({ sessionId })).state).toBe('idle')
          },
          { timeout: 60_000, interval: 200 }
        )
        await manager.close()
        await provider.close?.()
        await downgradeToLegacySdkOnly(providerDirectory)
        const reopened = builtCursor({
          clientName: 'hyper-test',
          dataDirectory
        })
        registerCursorKeeperLaunch(reopened, () =>
          workerLaunch(providerDirectory)
        )
        manager = await createSessionManager({
          dataDirectory,
          keeperBinary,
          providers: [reopened]
        })
        const commandId = createId()
        await expect(
          manager.send({ queue: false, sessionId, commandId, prompt: 'run' })
        ).resolves.toBe('queued')
        await vi.waitFor(async () => {
          const entries: SharedEntry[] = []
          await manager.read({ sessionId }, entry => {
            entries.push(entry)
          })
          expect(entries).toContainEqual(
            expect.objectContaining({
              type: 'message.resolved',
              messageId: commandId,
              outcome: 'failed',
              reason: expect.stringMatching(/1\.6\.1/)
            })
          )
        })
        const view = await manager.getSession({ sessionId })
        expect(view.settings?.['permission']).toBe('accept-edits')
      } finally {
        await manager.close().catch(() => undefined)
        await provider.close?.()
        await rm(root, { recursive: true, force: true })
      }
    })
  },
  120_000
)
