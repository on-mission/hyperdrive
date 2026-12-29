import type * as ChildProcessModule from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { statusOf } from '../../../test/provider-account.js'
import { testTempRoot } from '../../../test/temp-root.js'
import { Catalogue } from '../../catalogue.js'
import { cursorCatalogue } from '../catalogue.js'
import { CursorModelId, toSdkSelection } from '../model-id.js'
import { sdkVersion } from '../sdk-install.js'
import { createCursorServices, cursorVersionIssues } from '../services.js'
import { workerEnvironment } from '../worker-client.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

// Every process spawned through `node:child_process`, recorded and otherwise
// untouched, so a test can tell whether a Cursor worker was started.
const spawned = vi.hoisted(
  () => [] as { args: readonly string[]; child: ChildProcess }[]
)
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  const recorded = ((...input: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...input)
    spawned.push({ args: input[1] ?? [], child })
    return child
  }) as typeof actual.spawn
  return { ...actual, spawn: recorded }
})

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true })
})

const provider = async (
  mode: Parameters<typeof writeSdkStandIn>[1] = 'normal'
) => {
  const root = await mkdtemp(join(testTempRoot(), 'cursor-test-'))
  roots.push(root)
  const directory = `${root}/providers/cursor`
  await writeSdkStandIn(directory, mode)
  return createCursorServices(
    { clientName: 'test', dataDirectory: root },
    process.execPath
  )
}

// Above the worker waits, so a slow run fails on its own wait, not the test cap.
describe('Cursor', { timeout: 20_000 }, () => {
  it('does not report a newer SDK as needing an update', () => {
    expect(cursorVersionIssues('1.6.2')).toBeUndefined()
  })
  it('reports the legacy SDK limitation after sign-in', async () => {
    const root = await mkdtemp(join(testTempRoot(), 'cursor-test-'))
    roots.push(root)
    const directory = `${root}/providers/cursor`
    await writeSdkStandIn(directory)
    await rename(`${directory}/sdk/${sdkVersion}`, `${directory}/sdk/1.5.5`)
    await writeFile(`${directory}/sdk/1.5.5/complete`, '1.5.5')
    const p = createCursorServices(
      { clientName: 'test', dataDirectory: root },
      process.execPath
    )
    expect((await statusOf(p.account)).status).toBe('not-signed-in')
    const signIn = await p.account.signIn?.start({
      signal: new AbortController().signal
    })
    expect(await signIn?.finished).toBe('signed-in')
    expect(await statusOf(p.account)).toEqual({
      status: 'needs-update',
      plan: null,
      email: 'a@b.c',
      version: '1.5.5',
      issues: [
        {
          component: 'Cursor SDK',
          feature: 'Auto-accept edits',
          requiredVersion: sdkVersion,
          currentVersion: '1.5.5'
        }
      ]
    })
    await p.close()
  })
  it('removes Node loader controls but preserves the ordinary environment', () => {
    const names = [
      'NODE_OPTIONS',
      'NODE_PATH',
      'NODE_REPL_EXTERNAL_MODULE',
      'NODE_V8_COVERAGE',
      'ELECTRON_RUN_AS_NODE'
    ] as const
    const original = names.map(name => process.env[name])
    try {
      for (const name of names) process.env[name] = 'untrusted'
      const env = workerEnvironment()
      for (const name of names) expect(env[name]).toBeUndefined()
      expect(env['PATH']).toBe(process.env['PATH'])
    } finally {
      names.forEach((name, index) => {
        const value = original[index]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      })
    }
  })

  it('maps the catalogue selection to exact SDK params', () => {
    const row = {
      id: 'grok-4.7',
      displayName: 'Grok 4.7',
      parameters: [
        { id: 'effort', values: [{ value: 'low' }, { value: 'high' }] }
      ]
    }
    const catalog = cursorCatalogue([row])
    expect(catalog.models[0]?.maker).toBe('Grok')
    expect(
      catalog.models[0]?.options.some(option => option.id === 'effort')
    ).toBe(true)
    expect(toSdkSelection(row, { effort: 'high' })).toEqual({
      id: 'grok-4.7',
      params: [{ id: 'effort', value: 'high' }]
    })
    const selected = Catalogue.resolve(catalog, {
      model: row.id,
      settings: { effort: 'high', permission: 'full' }
    })
    expect(CursorModelId.vendorId(selected)).toBe(row.id)
  })

  // The worker's `login-url` is the user's own OAuth link, with `code`,
  // `state` and `code_challenge` in its query: it is handed back byte for
  // byte, since a redaction that reached it would break the sign-in.
  it('uses SDK browser sign-in and never relays its key', async () => {
    const p = await provider()
    expect((await statusOf(p.account)).status).toBe('not-signed-in')
    const signIn = await p.account.signIn!.start({
      signal: new AbortController().signal
    })
    expect(signIn.url).toBe(
      'https://cursor.com/loginDeepControl?challenge=Ch4ll&uuid=u1&mode=login&code=true&state=S0meState&code_challenge=Ch4ll&code_challenge_method=S256'
    )
    expect(await signIn.finished).toBe('signed-in')
    expect((await statusOf(p.account)).status).toBe('ready')
    expect(JSON.stringify(signIn)).not.toContain('SECRET_STAND_IN_KEY')
    await p.close()
  })

  // A call that lands while `stopEverything` runs must not start a worker:
  // the provider is closed, so nothing it spawns would ever be stopped.
})
