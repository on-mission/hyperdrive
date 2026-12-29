import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { KeeperClient } from '../../../keeper/client.js'
import { spawnKeeper } from '../../../keeper/client.js'
import { prepareSocketRoot } from '../../../platform/host.js'
import { windowsEnvironmentKeys } from '../../../platform/index.js'
import { incarnation, stdioChannel } from '../../../test/fake-keeper.js'
import { stopTestKeeper } from '../../../test/stop-keeper.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { antigravityProcessEnvironment } from '../environment.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'the Keeper passes through the harness environment after account variables are removed',
  async () => {
    if (keeperBinary === null)
      throw new Error('Keeper test binary is unavailable.')
    const directory = await mkdtemp(
      join(testTempRoot(), 'hyper-agent-environment-')
    )
    const socketRoot = testSocketRoot(directory, 's')
    const sessionDirectory = join(directory, 'session')
    const observation = join(directory, 'environment.json')
    const check = `

      require('node:fs').writeFileSync(process.argv[1], JSON.stringify({
        explicit: process.env.HYPER_EXPLICIT_ENV_TEST,
        extra: process.env.HYPER_EXTRA_ENV_TEST,
        hasKey: Object.hasOwn(process.env, 'GOOGLE_API_KEY'),
        hasBaseUrl: Object.hasOwn(process.env, 'GOOGLE_BASE_URL'),
      }));
      process.stdin.resume();
    `
    let client: KeeperClient | undefined
    const fixture = {
      HYPER_EXPLICIT_ENV_TEST: 'child',
      HYPER_EXTRA_ENV_TEST: '',
      GOOGLE_API_KEY: 'fixture-key',
      GOOGLE_BASE_URL: 'https://example.test'
    }
    for (const [key, value] of Object.entries(fixture)) vi.stubEnv(key, value)
    const allowedKeys = windowsEnvironmentKeys({
      ...fixture,
      ...testAgentEnvironment()
    })
    const env = Object.fromEntries(
      Object.entries(antigravityProcessEnvironment()).filter(([key]) =>
        Object.hasOwn(allowedKeys, key)
      )
    )
    try {
      await prepareSocketRoot(socketRoot)
      await mkdir(sessionDirectory, { mode: 0o700 })
      client = await spawnKeeper({
        keeperBinary,
        incarnation,
        sessionDirectory,
        socketRoot,
        diagnosticLog: join(directory, 'diagnostic.log'),
        recordCapBytes: null,
        launch: {
          command: process.execPath,
          args: ['-e', check, observation],
          cwd: directory,
          env,
          channels: [{ type: 'stdio', id: stdioChannel }]
        }
      })
      await vi.waitFor(async () => {
        expect(JSON.parse(await readFile(observation, 'utf8'))).toEqual({
          explicit: 'child',
          extra: '',
          hasKey: false,
          hasBaseUrl: false
        })
      })
    } finally {
      vi.unstubAllEnvs()
      if (client !== undefined) await stopTestKeeper(client, 0)
      await rm(directory, { recursive: true, force: true, maxRetries: 5 })
    }
  }
)
