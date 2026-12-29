import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import type * as SdkInstall from '../sdk-install.js'
import { createClaudeServices } from '../services.js'

const fake = vi.hoisted(() => {
  const state: {
    path: string
    version: string
    usageReads: number
    authReads: number
  } = {
    path: '',
    version: '2.1.337',
    usageReads: 0,
    authReads: 0
  }
  return state
})

vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof FsPromises>()),
  mkdir: async () => undefined
}))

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
    initializationResult: async () => ({
      account: {
        apiProvider: 'firstParty',
        email: 'test@example.com',
        subscriptionType: 'max'
      },
      models: []
    }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      fake.usageReads += 1

      return {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: fake.usageReads === 1 ? 25 : 10,
            resets_at: '2026-12-11T15:00:00Z'
          }
        }
      }
    }
  })
}))

// Hermetic against the host: a managed MCP config on this machine would drop
// `strictMcpConfig` from every probe. managed-mcp.test.ts covers both.
vi.mock('../managed-mcp.js', () => ({
  claudeManagedMcpPath: () => '/nonexistent/hyper-test/managed-mcp.json'
}))

vi.mock('../../../platform/index.js', async importOriginal => {
  const actual = await importOriginal<typeof Platform>()
  return {
    ...actual,
    processEnvironment: () => ({}),
    findExecutable: () => {
      return fake.path
    },
    runCommand: async (input: { argv: string[] }) => {
      if (input.argv[1] === 'auth') fake.authReads++
      return {
        status: 0,
        stdout:
          input.argv[1] === '--version'
            ? fake.version
            : JSON.stringify({
                loggedIn: true,
                authMethod: 'claude.ai'
              }),
        stderr: '',
        signal: null,
        timedOut: false
      }
    }
  }
})

const temp = { folder: '' }

beforeEach(async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.useFakeTimers()
  fake.version = '2.1.337'
  fake.usageReads = 0
  fake.authReads = 0
  temp.folder = await mkdtemp(join(tmpdir(), 'hyper-limits-test-'))
  fake.path = join(temp.folder, 'claude-fake')
  await writeFile(fake.path, '')
  await utimes(fake.path, 100, 100)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(temp.folder, { recursive: true, force: true })
})

const create = (): ReturnType<typeof createClaudeServices> =>
  createClaudeServices({
    clientName: 'test',
    executable: fake.path,
    dataDirectory: temp.folder
  })

const readLimits = (provider: ReturnType<typeof createClaudeServices>) => {
  const limits = provider.account.limits
  if (limits === undefined) throw new Error('Claude reads no plan limits.')
  return limits(new AbortController().signal).then(value =>
    value.kind === 'read' ? value.limits : value
  )
}

test('explicit limits calls read fresh values', async () => {
  const provider = create()
  try {
    const first = await readLimits(provider)
    await vi.advanceTimersByTimeAsync(1)
    const second = await readLimits(provider)
    expect(first).toMatchObject({
      windows: [expect.objectContaining({ usedPercent: 25 })]
    })
    expect(second).toMatchObject({
      windows: [expect.objectContaining({ usedPercent: 10 })]
    })
    expect(fake.usageReads).toBe(2)
    expect(fake.authReads).toBe(0)
  } finally {
    await provider.close()
  }
})
