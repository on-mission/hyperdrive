import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AccountLimits } from '../../../events/schema.js'
import { codex } from '../../../index.js'
import type * as Platform from '../../../platform/index.js'
import { createCodexServices } from '../services.js'
import { limitsFromRead } from '../usage.js'

const fake = vi.hoisted(() => {
  const state: {
    limitMode: boolean
    account: unknown
    rateLimits: unknown
    rateLimitsFails: boolean
    holdRateLimits: Promise<void> | null
    rateLimitsReads: number
    path: string
    commands: string[]
    version: string
    doctor: string
    doctorStatus: number
    doctorTimeout: number | null | undefined
    versionStatus: number
    versionTimedOut: boolean
    signedIn: boolean
    loginStatusFails: boolean
    email: string
    nextAccountReadEmail: string | null
    accountReads: number
    accountReadDelayMs: number
    holdVersion: Promise<void> | null
    holdNextLoginStatus: Promise<void> | null
    holdNextAccountRead: Promise<void> | null
    completeLogin: ((params: unknown) => void) | null
    authUrl: string
  } = {
    limitMode: false,
    account: null,
    rateLimits: null,
    rateLimitsFails: false,
    holdRateLimits: null,
    rateLimitsReads: 0,
    path: '',
    commands: [],
    version: 'codex-cli 0.174.0',
    doctor: '',
    doctorStatus: 0,
    doctorTimeout: null,
    versionStatus: 0,
    versionTimedOut: false,
    signedIn: false,
    loginStatusFails: false,
    email: 'first@example.com',
    nextAccountReadEmail: null,
    accountReads: 0,
    accountReadDelayMs: 0,
    holdVersion: null,
    holdNextLoginStatus: null,
    holdNextAccountRead: null,
    completeLogin: null,
    authUrl: 'https://example.com/login'
  }
  return state
})

vi.mock('../../../platform/index.js', async importOriginal => ({
  ...(await importOriginal<typeof Platform>()),
  processEnvironment: () => ({}),
  findExecutable: () => fake.path,
  runCommand: async (input: { argv: string[]; timeoutMs?: number }) => {
    const command = input.argv.slice(1).join(' ')
    fake.commands.push(command)
    if (command === 'doctor --json') {
      fake.doctorTimeout = input.timeoutMs
      return {
        status: fake.doctorStatus,
        stdout: fake.doctor,
        stderr: fake.doctorStatus ? 'doctor failed' : '',
        signal: null,
        timedOut: false
      }
    }
    if (command === '--version' && fake.holdVersion !== null)
      await fake.holdVersion
    const signedIn = fake.signedIn
    const held = command === 'login status' ? fake.holdNextLoginStatus : null
    if (held !== null) {
      fake.holdNextLoginStatus = null
      await held
    }
    if (command === 'login status' && fake.loginStatusFails) {
      return {
        status: 2,
        stdout: '',
        stderr: 'unexpected failure',
        signal: null,
        timedOut: false
      }
    }
    return {
      status: command === '--version' ? fake.versionStatus : signedIn ? 0 : 1,
      stdout: command === '--version' ? fake.version : '',
      stderr: command === 'login status' && !signedIn ? 'Not logged in' : '',
      signal: null,
      timedOut: command === '--version' && fake.versionTimedOut
    }
  }
}))

vi.mock('../app-server.js', () => ({
  handshake: async () => undefined,
  openAppServer: async () => ({
    closed: new Promise(() => undefined),
    notify: () => undefined,
    onFrame: () => () => undefined,
    onNotification: (method: string, callback: (params: unknown) => void) => {
      if (method === 'account/login/completed') fake.completeLogin = callback
      return () => undefined
    },
    request: async (method: string) => {
      if (method === 'model/list') return { data: [], nextCursor: null }
      if (fake.limitMode && method === 'account/read') return fake.account
      if (fake.limitMode && method === 'account/rateLimits/read') {
        fake.rateLimitsReads += 1
        if (fake.holdRateLimits !== null) await fake.holdRateLimits
        if (fake.rateLimitsFails) throw new Error('rate limits unavailable')
        return fake.rateLimits
      }
      if (method === 'account/login/start') {
        return {
          type: 'chatgpt',
          authUrl: fake.authUrl,
          loginId: 'login-1'
        }
      }
      if (method === 'account/read') {
        fake.accountReads += 1
        const email = fake.nextAccountReadEmail ?? fake.email
        fake.nextAccountReadEmail = null
        const held = fake.holdNextAccountRead
        if (held !== null) {
          fake.holdNextAccountRead = null
          await held
        }
        if (fake.accountReadDelayMs > 0) {
          await new Promise<void>(resolve =>
            setTimeout(resolve, fake.accountReadDelayMs)
          )
        }
        return {
          account: {
            type: 'chatgpt',
            planType: 'pro',
            email
          },
          requiresOpenaiAuth: false
        }
      }
      return {}
    },
    stop: async () => undefined
  })
}))

const temp = { folder: '' }

beforeEach(async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.useFakeTimers()
  fake.commands.length = 0
  fake.version = 'codex-cli 0.174.0'
  fake.doctor = ''
  fake.doctorStatus = 0
  fake.doctorTimeout = null
  fake.versionStatus = 0
  fake.versionTimedOut = false
  fake.signedIn = false
  fake.loginStatusFails = false
  fake.email = 'first@example.com'
  fake.nextAccountReadEmail = null
  fake.accountReads = 0
  fake.accountReadDelayMs = 0
  fake.holdNextLoginStatus = null
  fake.holdNextAccountRead = null
  fake.completeLogin = null
  fake.authUrl = 'https://example.com/login'
  temp.folder = await mkdtemp(join(tmpdir(), 'hyper-codex-status-'))
  fake.path = join(temp.folder, 'codex-fake')
  await writeFile(fake.path, '')
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(temp.folder, { recursive: true, force: true })
})

const create = () =>
  createCodexServices({ clientName: 'test', executable: fake.path })

// `account/login/start` hands back the user's own OAuth link, with `code`,
// `state` and `code_challenge` in its query. It is the sign-in's link byte
// for byte: a redaction that reached it would break the sign-in.
test('the sign-in link is the authUrl Codex returned, byte for byte', async () => {
  fake.authUrl =
    'https://auth.openai.com/oauth/authorize?response_type=code&code=true&client_id=c&state=S0meState&code_challenge=Ch4ll&code_challenge_method=S256'
  const provider = create()
  const signIn = await provider.account.signIn!.start({
    signal: new AbortController().signal,
    lane: 'chatgpt-browser'
  })
  expect(signIn.url).toBe(
    'https://auth.openai.com/oauth/authorize?response_type=code&code=true&client_id=c&state=S0meState&code_challenge=Ch4ll&code_challenge_method=S256'
  )
  await provider.account.signIn!.cancel()
  await signIn.finished.catch(() => undefined)
  await provider.close()
})

test('the Keeper provider closes an unfinished sign-in and can start another', async () => {
  const provider = codex({ clientName: 'test', executable: fake.path })
  for (const _ of [1, 2]) {
    const signIn = await provider.account.signIn!.start({
      signal: new AbortController().signal,
      lane: 'chatgpt-browser'
    })
    expect(signIn?.url).toBe(fake.authUrl)
    await provider.close?.()
    expect(await signIn?.finished).toBe('cancelled')
  }
})

const chatgpt = {
  account: { type: 'chatgpt', planType: 'pro', email: 'person@example.com' },
  requiresOpenaiAuth: false
}

const rateLimits = {
  rateLimits: {
    limitId: 'codex',
    planType: 'pro',
    primary: {
      usedPercent: 12,
      resetsAt: 1_800_000_000,
      windowDurationMins: 300
    },
    secondary: {
      usedPercent: 40,
      resetsAt: 1_800_500_000,
      windowDurationMins: 10_080
    }
  },
  ordinaryUsageAllowed: true
}

describe('Codex account limits', () => {
  beforeEach(() => {
    fake.limitMode = true
    fake.account = chatgpt
    fake.rateLimits = rateLimits
    fake.rateLimitsFails = false
    fake.holdRateLimits = null
    fake.rateLimitsReads = 0
  })
  afterEach(() => {
    fake.limitMode = false
  })

  const createLimitProvider = () =>
    createCodexServices({ clientName: 'test', executable: '/synthetic/codex' })

  // `limits` is optional on the account contract; Codex always has it.
  const limitsOf = (
    provider: ReturnType<typeof create>
  ): Promise<AccountLimits | null> => {
    const read = provider.account.limits
    if (read == null) throw new Error('Codex has no limits read.')
    return read(new AbortController().signal).then(value =>
      value.kind === 'read' ? value.limits : null
    )
  }

  test('each explicit limits call reads the current value', async () => {
    const provider = createLimitProvider()
    const first = await limitsOf(provider)
    expect(first).toEqual(limitsFromRead(rateLimits, Date.now()))
    await vi.advanceTimersByTimeAsync(1)
    expect(await limitsOf(provider)).toEqual(
      limitsFromRead(rateLimits, Date.now())
    )
    expect(fake.rateLimitsReads).toBe(2)
    await provider.close()
  })
})
