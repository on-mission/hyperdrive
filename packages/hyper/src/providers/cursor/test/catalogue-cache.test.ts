import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { testTempRoot } from '../../../test/temp-root.js'
import { cursor } from '../index.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

const grok = [{ id: 'grok-4.7', displayName: 'Grok 4.7' }]
const roots: string[] = []

let currentModels = grok
let holdModels: Promise<void> | null = null
let failModels = false
let loggedIn = true
let failLogin = false
let workerSdkVersion: string | undefined = '1.6.1'

vi.mock('../worker-client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../worker-client.js')>()
  return {
    ...actual,
    createCursorWorker: () =>
      ({
        call: async (
          op: string,
          _input?: unknown,
          onReply?: (reply: { event?: string; url?: string }) => void
        ) => {
          if (op === 'models') {
            const snapshot = currentModels
            const held = holdModels
            holdModels = null
            if (held !== null) await held
            if (failModels)
              throw Object.assign(new Error('rate limit'), {
                code: 'rate_limit_exceeded'
              })
            return {
              models: snapshot,
              ...(workerSdkVersion === undefined
                ? {}
                : { sdkVersion: workerSdkVersion })
            }
          }
          if (op === 'status')
            return {
              status: loggedIn ? 'logged-in' : 'logged-out',
              email: 'test@example.com'
            }
          if (op === 'login') {
            onReply?.({ event: 'login-url', url: 'https://example.com' })
            if (failLogin) throw new Error('login failed')
            return 'signed-in'
          }
          if (op === 'cancel-login') {
            loggedIn = false
            return null
          }
          throw new Error(`unexpected op ${op}`)
        },
        isRunning: true,
        stop: async () => {}
      }) as ReturnType<typeof actual.createCursorWorker>
  }
})

const nextProvider = async () => {
  const root = await mkdtemp(join(testTempRoot(), 'cursor-next-catalogue-'))
  roots.push(root)
  const directory = join(root, 'providers', 'cursor')
  await mkdir(directory, { recursive: true })
  await writeSdkStandIn(directory, 'normal')
  const provider = cursor({ clientName: 'test', dataDirectory: root })
  provider.configure?.({
    nodeBinary: process.execPath,
    report: () => undefined
  })
  return provider
}

beforeEach(() => {
  vi.useRealTimers()
})

afterEach(async () => {
  vi.useRealTimers()
  currentModels = grok
  holdModels = null
  failModels = false
  loggedIn = true
  failLogin = false
  for (const root of roots.splice(0))
    await import('node:fs/promises').then(fs =>
      fs.rm(root, { recursive: true, force: true })
    )
})

test('accept-edits is unavailable when the running worker reports SDK 1.5.5', async () => {
  workerSdkVersion = '1.5.5'
  const provider = await nextProvider()
  const read = provider.models?.catalogue
  if (read === undefined) throw new Error('catalogue missing')
  const catalog = await read({ signal: new AbortController().signal })
  const permission = catalog.models[0]?.options.find(
    option => option.role === 'permission'
  )
  expect(permission?.kind).toBe('select')
  if (permission?.kind !== 'select') return
  expect(
    permission.choices.find(choice => choice.id === 'accept-edits')?.unavailable
  ).toBeDefined()
  await provider.close?.()
  workerSdkVersion = '1.6.1'
})

test('accept-edits is unavailable when the running worker omits sdkVersion', async () => {
  workerSdkVersion = undefined
  const provider = await nextProvider()
  const read = provider.models?.catalogue
  if (read === undefined) throw new Error('catalogue missing')
  const catalog = await read({ signal: new AbortController().signal })
  const permission = catalog.models[0]?.options.find(
    option => option.role === 'permission'
  )
  expect(permission?.kind).toBe('select')
  if (permission?.kind !== 'select') return
  expect(
    permission.choices.find(choice => choice.id === 'accept-edits')?.unavailable
  ).toBeDefined()
  await provider.close?.()
  workerSdkVersion = '1.6.1'
})
