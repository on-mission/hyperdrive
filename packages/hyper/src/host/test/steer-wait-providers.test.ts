import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManagerForKeeper } from '../../manager/index.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { codex } from '../../providers/codex/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const waitFor = (fn: () => unknown) => vi.waitFor(fn, { timeout: 15_000 })

const binary = inject('hyperKeeperBinary')
const agent = fileURLToPath(new URL('./steer-wait-agent.cjs', import.meta.url))

test.skipIf(binary === null).each([true, false])(
  'a stranger provider with steerMayStaySilent=%s controls the Stop wait',
  async mayStaySilent => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-stranger-steer-'))
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const { steerMayStaySilent: _codexCapability, ...agentWithoutCapability } =
      base.agent
    const provider = {
      ...base,
      id: 'stranger' as typeof base.id,
      agent: {
        ...agentWithoutCapability,
        ...(mayStaySilent ? { steerMayStaySilent: true } : {}),
        launchSpec: () => ({
          command: process.execPath,
          args: [agent, 'codex', root, 'accepted-stop'],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
        })
      },
      models: {
        ...base.models,
        catalogue: async () =>
          catalogueSchema.parse({
            provider: 'stranger',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'fixture-model',
                maker: 'Test',
                family: null,
                version: null,
                displayName: 'Fixture',
                recommended: true,
                contextWindow: null,
                options: []
              }
            ]
          })
      }
    }
    const manager = await createSessionManagerForKeeper({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      nodeBinary: process.execPath,
      providers: [provider]
    })
    const session = { sessionId: 'session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'stranger',
        model: 'fixture-model',
        folder: root,
        commandId: 'first',
        prompt: 'first'
      })
      await waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).not.toBeNull()
      )
      const sending = manager.send({
        ...session,
        commandId: 'follow',
        prompt: 'follow',
        queue: false
      })
      void sending.catch(() => undefined)
      await waitFor(() => stat(join(root, 'steer')))
      const stopping = manager.stop({ ...session, commandId: 'stop' })
      void stopping.catch(() => undefined)
      await waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
      if (!mayStaySilent) {
        await expect(
          Promise.race([
            stopping,
            new Promise(resolve => setTimeout(() => resolve('pending'), 200))
          ])
        ).resolves.toBe('pending')
        await writeFile(join(root, 'answer-staged'), 'delivered')
        await rename(join(root, 'answer-staged'), join(root, 'answer'))
      }
      await expect(stopping).resolves.toBe('stopped')
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
