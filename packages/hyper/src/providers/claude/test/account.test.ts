import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import type * as SdkInstall from '../sdk-install.js'
import { createClaudeServices } from '../services.js'

const fake = vi.hoisted(() => {
  const state: {
    path: string
    signedIn: boolean
    authMethod: string | null
    version: string
    email: string
    models: { value: string; displayName: string }[]
    finishLogin: ((status?: number) => void) | null
    holdNextAccountProbe: Promise<void> | null
    loginOutput: string
  } = {
    path: '',
    signedIn: false,
    authMethod: 'claude.ai',
    version: '2.1.337',
    email: 'test@example.com',
    models: [],
    finishLogin: null,
    holdNextAccountProbe: null,
    loginOutput: 'https://claude.ai/login ready\n'
  }
  return state
})

// The account probe and sign-in each make and remove their own working folder
// (`hyper-claude-check-*`). Real disk work does not settle inside a zero-time
// fake-timer advance, so only that folder is stubbed: it resolves at once
// under a fixed name. Every other path, such as this file's own temp folder,
// reaches the real filesystem.
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof FsPromises>()
  const { basename } = await import('node:path')
  const isCheckFolder = (path: unknown): boolean =>
    typeof path === 'string' && basename(path).startsWith('hyper-claude-check-')
  // `rm` has one signature, so the stub is checked against it as written.
  // `mkdtemp` is overloaded on its encoding and no single arrow satisfies every
  // overload: the assertion is the one hand-signed claim here, and it is
  // narrow, as the stub forwards the real overload's own parameters.
  const rm: typeof original.rm = async (path, options) =>
    isCheckFolder(path) ? undefined : original.rm(path, options)
  const mkdtemp = (async (...args: Parameters<typeof original.mkdtemp>) =>
    isCheckFolder(args[0])
      ? `${args[0]}fixed`
      : original.mkdtemp(...args)) as typeof original.mkdtemp
  return { ...original, mkdtemp, rm } satisfies typeof FsPromises
})

vi.mock('../sdk-install.js', async importOriginal => {
  const original = await importOriginal<typeof SdkInstall>()
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  return {
    ...original,
    loadClaudeSdk: async () => sdk,
    sdkInstalled: () => true
  }
})

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => ({
    close: () => undefined,
    return: async () => ({ done: true, value: undefined }),
    initializationResult: async () => {
      // A held probe answers with the account that was signed in when it was
      // launched.
      const email = fake.email
      const models = fake.models
      const held = fake.holdNextAccountProbe
      if (held !== null) {
        fake.holdNextAccountProbe = null
        await held
      }
      return {
        account: {
          apiProvider: 'firstParty',
          email,
          subscriptionType: 'pro'
        },
        models
      }
    }
  })
}))

// Hermetic against the host: a managed MCP config on this machine would drop
// `strictMcpConfig` from every probe.
vi.mock('../managed-mcp.js', () => ({
  claudeManagedMcpPath: () => '/nonexistent/hyper-test/managed-mcp.json'
}))

vi.mock('../../../platform/index.js', async importOriginal => ({
  ...(await importOriginal<typeof Platform>()),
  processEnvironment: () => ({}),
  findExecutable: () => fake.path,
  runCommand: async (input: { argv: string[] }) => {
    const command = input.argv.slice(1).join(' ')
    const signedIn = fake.signedIn
    return {
      status:
        command === '--version' ||
        (signedIn && command === 'auth status --json')
          ? 0
          : 1,
      stdout:
        command === '--version'
          ? fake.version
          : JSON.stringify({
              loggedIn: signedIn,
              authMethod: signedIn ? fake.authMethod : null
            }),
      stderr: '',
      signal: null,
      timedOut: false
    }
  },
  startAttached: async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const exited = new Promise<{ status: number; signal: null }>(resolve => {
      fake.finishLogin = (status = 0) => {
        fake.signedIn = true
        resolve({ status, signal: null })
      }
    })
    queueMicrotask(() => stdout.write(fake.loginOutput))
    return { pid: 42, stdin, stdout, stderr, exited }
  },
  stopProcess: async () => {}
}))

const temp = { folder: '' }

beforeEach(async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.useFakeTimers()
  fake.signedIn = false
  fake.finishLogin = null
  fake.version = '2.1.337'
  fake.email = 'test@example.com'
  fake.models = []
  fake.holdNextAccountProbe = null
  fake.loginOutput = 'https://claude.ai/login ready\n'
  temp.folder = await mkdtemp(join(tmpdir(), 'hyper-version-test-'))
  fake.path = join(temp.folder, 'claude-fake')
  await writeFile(fake.path, '')
  await utimes(fake.path, 100, 100)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(temp.folder, { recursive: true, force: true })
})

// `claude auth login` prints the user's own OAuth link, with `code`, `state`
// and `code_challenge` in its query. It is handed back byte for byte: a
// redaction that reached it would break the sign-in.
test('the sign-in link is the one claude printed, byte for byte', async () => {
  fake.loginOutput =
    'Opening browser to sign in…\nhttps://claude.ai/oauth/authorize?code=true&client_id=c&state=S0meState&code_challenge=Ch4ll&code_challenge_method=S256\n'
  const provider = createClaudeServices({
    clientName: 'test',
    executable: fake.path,
    dataDirectory: temp.folder
  })
  const signIn = await provider.account.signIn!.start({
    signal: new AbortController().signal
  })
  expect(signIn.url).toBe(
    'https://claude.ai/oauth/authorize?code=true&client_id=c&state=S0meState&code_challenge=Ch4ll&code_challenge_method=S256'
  )
  await provider.account.signIn!.cancel()
  await signIn.finished.catch(() => undefined)
  await provider.close()
})

// Claude prints a terminal hyperlink (OSC 8) when its environment says the
// terminal takes one, for example under tmux. Recorded on Linux, 2.1.355.
test('a terminal hyperlink gives the link without its control characters', async () => {
  const link =
    'https://claude.ai/oauth/authorize?z-2nANIZCjZU_CJ9myCZtz8uLEBJCmajhagFiIFARUXSY'
  fake.loginOutput = `If the browser didn't open, visit:\n\u001b]8;;${link}\u0007${link}\u001b]8;;\u0007\n`
  const provider = createClaudeServices({
    clientName: 'test',
    executable: fake.path,
    dataDirectory: temp.folder
  })
  const signIn = await provider.account.signIn!.start({
    signal: new AbortController().signal
  })
  expect(signIn.url).toBe(link)
  await provider.account.signIn!.cancel()
  await signIn.finished.catch(() => undefined)
  await provider.close()
})

test('a probe from before sign-in cannot refill the catalogue cache', async () => {
  const provider = createClaudeServices({
    clientName: 'test',
    executable: fake.path,
    dataDirectory: temp.folder
  })
  const gate = Promise.withResolvers<void>()
  try {
    const signIn = await provider.account.signIn!.start({
      signal: new AbortController().signal
    })
    fake.models = [{ value: 'old', displayName: 'Old' }]
    fake.holdNextAccountProbe = gate.promise
    const old = provider.models.catalogue({
      signal: new AbortController().signal
    })
    await vi.waitFor(() => expect(fake.holdNextAccountProbe).toBeNull())
    fake.models = [{ value: 'new', displayName: 'New' }]
    fake.finishLogin?.()
    expect(await signIn.finished).toBe('signed-in')
    gate.resolve()
    expect((await old).models.map(model => model.id)).toEqual(['old'])
    expect(
      (
        await provider.models.catalogue({
          signal: new AbortController().signal
        })
      ).models.map(model => model.id)
    ).toEqual(['new'])
  } finally {
    gate.resolve()
    await provider.close()
  }
})
