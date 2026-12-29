import type * as Fs from 'node:fs'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import { statusOf } from '../../../test/provider-account.js'
import { claudeManagedMcpPath } from '../managed-mcp.js'
import type * as SdkInstall from '../sdk-install.js'
import { createClaudeServices } from '../services.js'

const linuxPath = '/etc/claude-code/managed-mcp.json'

// The SDK option these tests read, as the SDK names and types it.
type ProbeOptions = Pick<Options, 'strictMcpConfig'>

const fake = vi.hoisted(() => ({
  path: '',
  // Which managed-config paths exist. Every other path is real.
  managed: new Set<string>(),
  probes: [] as ProbeOptions[]
}))

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof Fs>()
  return {
    ...original,
    existsSync: (path: Fs.PathLike) =>
      String(path).endsWith('managed-mcp.json')
        ? fake.managed.has(String(path))
        : original.existsSync(path)
  }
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
  query: (input: { options: ProbeOptions }) => {
    fake.probes.push(input.options)
    return {
      close: () => undefined,
      initializationResult: async () => ({
        account: {
          apiProvider: 'firstParty',
          email: 'test@example.com',
          subscriptionType: 'pro'
        },
        models: []
      })
    }
  }
}))

vi.mock('../../../platform/index.js', async importOriginal => ({
  ...(await importOriginal<typeof Platform>()),
  processEnvironment: () => ({}),
  findExecutable: () => fake.path,
  runCommand: async (input: { argv: string[] }) => {
    const command = input.argv.slice(1).join(' ')
    return {
      status: 0,
      stdout:
        command === '--version'
          ? '2.1.337'
          : JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
      stderr: '',
      signal: null,
      timedOut: false
    }
  }
}))

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const pretend = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform
  })
}

const temp = { folder: '' }
const providers: Array<ReturnType<typeof createClaudeServices>> = []

beforeEach(async () => {
  fake.managed.clear()
  fake.probes.length = 0
  temp.folder = await mkdtemp(join(tmpdir(), 'hyper-managed-mcp-test-'))
  fake.path = join(temp.folder, 'claude-fake')
  await writeFile(fake.path, '')
  await utimes(fake.path, 100, 100)
})

afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.close()
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
  await rm(temp.folder, { recursive: true, force: true })
})

const probeOptions = async (): Promise<ProbeOptions> => {
  const provider = createClaudeServices({
    clientName: 'test',
    executable: fake.path,
    dataDirectory: temp.folder
  })
  providers.push(provider)
  await statusOf(provider.account)
  const [first] = fake.probes
  if (first === undefined) throw new Error('No account probe ran.')
  return first
}

// Claude Code refuses strict MCP mode beside a machine-wide managed config,
// so the account probe turns it on only when that file is absent.
test.each([
  ['exists', true, undefined],
  ['is absent', false, true]
] as const)('when the managed MCP config %s, the account probe’s strictMcpConfig is %s', async (_case, exists, strict) => {
  pretend('linux')
  if (exists) fake.managed.add(linuxPath)
  const options = await probeOptions()
  expect(options.strictMcpConfig).toBe(strict)
})
