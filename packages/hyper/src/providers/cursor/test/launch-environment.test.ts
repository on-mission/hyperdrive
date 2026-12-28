import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import {
  CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON,
  HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE,
  hydrateSdkLocalModelCatalogFromLaunchEnv
} from '../local-model-catalog.js'
import { workerEnvironment } from '../worker-client.js'

test('the worker override does not enter the worker environment', () => {
  vi.stubEnv('HYPER_CURSOR_WORKER_PATH', '/worker')
  vi.stubEnv('HYPER_UNRELATED_EXAMPLE', 'preserved')
  try {
    const env = workerEnvironment()
    expect(env['HYPER_CURSOR_WORKER_PATH']).toBeUndefined()
    expect(env['HYPER_UNRELATED_EXAMPLE']).toBe('preserved')
  } finally {
    vi.unstubAllEnvs()
  }
})

test('the catalogue pointer is consumed before a child inherits the environment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-catalog-env-'))
  const path = join(root, 'catalog.json')
  const catalog = '[{"id":"example"}]'
  vi.stubEnv(CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON, 'original')
  vi.stubEnv(HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE, path)
  try {
    await writeFile(path, catalog)
    hydrateSdkLocalModelCatalogFromLaunchEnv()
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `process.stdout.write(JSON.stringify({ pointer: process.env.HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE ?? null, catalog: process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON }))`
      ],
      { encoding: 'utf8' }
    )
    expect(child.status).toBe(0)
    expect(JSON.parse(child.stdout)).toEqual({ pointer: null, catalog })

    for (const value of ['', join(root, 'missing')]) {
      process.env[HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE] = value
      hydrateSdkLocalModelCatalogFromLaunchEnv()
      expect(process.env[HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE]).toBeUndefined()
    }
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
