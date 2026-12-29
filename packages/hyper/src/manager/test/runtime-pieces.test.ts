import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, test, vi } from 'vitest'
import { createSessionManager } from '../../index.js'
import { writeSdkStandIn } from '../../providers/cursor/test/sdk-stand-in.js'
import {
  keeperBinaryFor,
  keeperPackageName,
  nodeBinaryFor
} from '../runtime-pieces.js'

const dist = fileURLToPath(new URL('../../../dist/', import.meta.url))

afterEach(() => {
  vi.unstubAllEnvs()
})

test('the consumer’s Keeper path wins', () => {
  expect(keeperBinaryFor('keeper/here', () => '/unused/package.json')).toBe(
    resolve('keeper/here')
  )
})

test('the Keeper comes from the platform package', () => {
  const asked: string[] = []
  const found = keeperBinaryFor(
    undefined,
    name => {
      asked.push(name)
      return '/deps/keeper-package/package.json'
    },
    'linux',
    'arm64'
  )
  expect(asked).toEqual(['@on-mission/hyperdrive-keeper-linux-arm64'])
  expect(found).toBe(join('/deps/keeper-package', 'bin', 'hyper-keeper'))
  expect(
    keeperBinaryFor(undefined, () => '/deps/w/package.json', 'win32', 'x64')
  ).toBe(join('/deps/w', 'bin', 'hyper-keeper.exe'))
})

test('a missing Keeper package throws not-installed naming the package', async () => {
  expect(() =>
    keeperBinaryFor(undefined, () => undefined, 'freebsd', 'x64')
  ).toThrow(
    expect.objectContaining({
      kind: 'not-installed',
      message: expect.stringContaining(
        '@on-mission/hyperdrive-keeper-freebsd-x64'
      )
    })
  )
  const root = await mkdtemp(join(tmpdir(), 'hyper-runtime-'))
  try {
    await expect(
      createSessionManager({ dataDirectory: root, providers: [] })
    ).rejects.toMatchObject({
      kind: 'not-installed',
      message: expect.stringMatching(
        new RegExp(`${keeperPackageName()}.*keeperBinary`)
      )
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Node is the consumer’s path, else this process when it is Node', () => {
  expect(nodeBinaryFor('bin/node', { execPath: '/x', versions: {} })).toBe(
    resolve('bin/node')
  )
  expect(
    nodeBinaryFor(undefined, { execPath: '/usr/bin/node', versions: {} })
  ).toBe('/usr/bin/node')
})

test('Electron without nodeBinary throws', () => {
  const electron = {
    execPath: '/Applications/App.app/Contents/MacOS/App',
    versions: { node: '24.0.0', electron: '45.6.1' }
  }
  expect(() => nodeBinaryFor(undefined, electron)).toThrow(
    expect.objectContaining({
      kind: 'not-installed',
      message: expect.stringMatching(/Electron.*Pass nodeBinary/)
    })
  )
  expect(nodeBinaryFor('/bundled/node', electron)).toBe(
    resolve('/bundled/node')
  )
  expect(() =>
    nodeBinaryFor(undefined, { execPath: '/bun', versions: { bun: '1.3.0' } })
  ).toThrow(expect.objectContaining({ message: expect.stringMatching(/Bun/) }))
})

test('each built launcher finds its worker beside it, with no environment variable', async () => {
  for (const [launcher, worker] of [
    ['providers/claude/services.js', 'worker-main.js'],
    ['providers/cursor/launch.js', 'cursor-worker-main.js']
  ] as const) {
    const source = await readFile(join(dist, launcher), 'utf8')
    expect(source).toContain(`new URL('./${worker}', import.meta.url)`)
    expect(existsSync(join(dirname(join(dist, launcher)), worker))).toBe(true)
  }
  const root = await mkdtemp(join(tmpdir(), 'hyper-worker-'))
  try {
    const sdk = join(root, 'providers', 'cursor')
    await writeSdkStandIn(sdk, 'normal')
    vi.stubEnv('HYPER_CURSOR_WORKER_PATH', '/somewhere/else.js')
    const { workerLaunch } = await import(
      pathToFileURL(join(dist, 'providers/cursor/launch.js')).href
    )
    const launch = await workerLaunch(sdk)
    expect(launch.workerPath).toBe(
      join(dist, 'providers/cursor/cursor-worker-main.js')
    )
    expect(launch.env['HYPER_CURSOR_WORKER_PATH']).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
