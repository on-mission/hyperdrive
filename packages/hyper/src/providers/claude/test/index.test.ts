import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type {
  Options,
  SpawnedProcess,
  SpawnOptions
} from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import type * as Platform from '../../../platform/index.js'
import { resetFakeProc } from '../../../test/fake-proc.js'
import { statusOf } from '../../../test/provider-account.js'
import type * as SdkInstall from '../sdk-install.js'
import { createClaudeServices } from '../services.js'

type ProbeOptions = Pick<
  Options,
  | 'cwd'
  | 'settingSources'
  | 'pathToClaudeCodeExecutable'
  | 'env'
  | 'spawnClaudeCodeProcess'
>

type Seen = { cwd: string }

const fake = vi.hoisted(() => {
  const state: {
    path: string
    signedIn: boolean
    probes: Array<{ options: ProbeOptions; seen: Seen }>
    logins: Seen[]
    handed: SpawnOptions[]
    children: FakeChild[]
    holdChildExit: boolean
    removalsAsked: string[]
    removedWhileRunning: string[]
    made: string[]
    holdFolder: Promise<void> | null
  } = {
    path: '',
    signedIn: true,
    probes: [],
    logins: [],
    handed: [],
    children: [],
    holdChildExit: false,
    removalsAsked: [],
    removedWhileRunning: [],
    made: [],
    holdFolder: null
  }
  return state
})

const fakeClaudePid = 2 ** 30

type FakeChild = EventEmitter & {
  readonly stdin: PassThrough
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly pid: number
  readonly cwd: string | undefined
  killed: boolean
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  exited: boolean
  readonly kills: string[]
  kill: (signal?: NodeJS.Signals) => boolean
  exit: (status?: number) => void
}

const fakeChild = (cwd: string | undefined): FakeChild => {
  const child: FakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: fakeClaudePid,
    cwd,
    killed: false,
    exitCode: null,
    signalCode: null,
    exited: false,
    kills: [],
    kill: (signal: NodeJS.Signals = 'SIGTERM'): boolean => {
      child.kills.push(signal)
      child.killed = true
      return true
    },
    exit: (status = 0): void => {
      if (child.exited) return
      child.exited = true
      child.exitCode = status
      child.emit('exit', status, null)
      child.emit('close', status, null)
    }
  })
  child.stdin.on('finish', () => {
    if (!fake.holdChildExit) child.exit()
  })
  return child
}

const startFakeClaude = (input: {
  argv: readonly string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  detached?: boolean
}): Platform.RunningProcess => {
  const child = fakeChild(input.cwd)
  fake.children.push(child)

  const process: SpawnedProcess = child
  const exited = new Promise<Platform.ProcessExit>(resolve => {
    process.once('exit', (status, signal) => resolve({ status, signal }))
  })
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited
  }
}

const observe = (cwd: string | undefined): Seen => ({ cwd: cwd ?? '' })

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof FsPromises>()
  const { fakeProcFs } = await import('../../../test/fake-proc.js')
  return {
    ...original,
    ...fakeProcFs(original),
    rm: (async (path, options) => {
      if (fake.probes.some(probe => probe.seen.cwd === path)) {
        fake.removalsAsked.push(String(path))
        if (fake.children.some(child => child.cwd === path && !child.exited)) {
          fake.removedWhileRunning.push(String(path))
        }
      }
      await original.rm(path, options)
    }) satisfies typeof original.rm,
    mkdtemp: async (prefix: string) => {
      const made = await original.mkdtemp(prefix)
      if (basename(prefix).startsWith('hyper-claude-check-')) {
        fake.made.push(made)
        if (fake.holdFolder !== null) await fake.holdFolder
      }
      return made
    }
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
    const { options } = input
    fake.probes.push({ options, seen: observe(options.cwd) })

    const abort = new AbortController()

    const handed: SpawnOptions = {
      command: String(options.pathToClaudeCodeExecutable),
      args: [
        '--output-format',
        'stream-json',
        '--verbose',
        '--input-format',
        'stream-json',
        '--setting-sources',
        'user'
      ],
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { ...options.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' },
      signal: abort.signal
    }
    const spawner = options.spawnClaudeCodeProcess
    const child: { process: SpawnedProcess | null } = { process: null }
    if (spawner !== undefined) {
      fake.handed.push(handed)

      const spawned = spawner(handed)

      spawned.on('error', () => {})
      child.process = spawned
    }
    const endStdin = (): void => {
      child.process?.stdin.end()
    }
    return {
      close: () => {
        endStdin()
      },
      return: async () => {
        endStdin()

        return { done: true, value: undefined }
      },
      initializationResult: async () => {
        return {
          account: {
            apiProvider: 'firstParty',
            email: 'test@example.com',
            subscriptionType: 'pro'
          },
          models: []
        }
      }
    }
  }
}))

vi.mock('../managed-mcp.js', () => ({
  claudeManagedMcpPath: () => '/nonexistent/hyper-test/managed-mcp.json'
}))

vi.mock('../../../platform/index.js', async importOriginal => {
  const original = await importOriginal<typeof Platform>()
  return {
    ...original,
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
            ? '2.1.337'
            : JSON.stringify({
                loggedIn: signedIn,
                authMethod: signedIn ? 'claude.ai' : null
              }),
        stderr: '',
        signal: null,
        timedOut: false
      }
    },
    startAttached: async (input: {
      argv: readonly string[]
      cwd?: string
      env?: NodeJS.ProcessEnv
      detached?: boolean
    }) => {
      if (fake.handed.some(handed => handed.command === input.argv[0])) {
        return startFakeClaude(input)
      }
      fake.logins.push(observe(input.cwd))
      throw new Error('unexpected login process')
    }
  }
})

const temp = { folder: '' }
const providers: Array<ReturnType<typeof createClaudeServices>> = []

const create = () => {
  const provider = createClaudeServices({
    clientName: 'test',
    executable: fake.path,
    dataDirectory: temp.folder
  })
  providers.push(provider)
  return provider
}

const until = async (
  done: () => boolean,
  limitMs = 2_000
): Promise<boolean> => {
  const start = performance.now()
  while (!done()) {
    if (performance.now() - start > limitMs) return false
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  return true
}

const holdClaudeExit = (): { release: () => void } => {
  fake.holdChildExit = true
  return {
    release: () => {
      fake.holdChildExit = false
      for (const child of fake.children) child.exit()
    }
  }
}

const watchSettled = (
  promise: Promise<unknown>
): { settled: boolean; done: Promise<void> } => {
  const state = { settled: false, done: Promise.resolve() }
  state.done = promise.then(
    () => {
      state.settled = true
    },
    () => {
      state.settled = true
    }
  )
  return state
}

const rejectionReason = (error: unknown): string =>
  error instanceof HyperFailure ? error.kind : 'not-a-hyper-failure'

beforeEach(async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  fake.signedIn = true
  fake.probes.length = 0
  fake.logins.length = 0

  fake.handed.length = 0

  fake.children.length = 0
  fake.holdChildExit = false

  fake.removalsAsked.length = 0
  fake.removedWhileRunning.length = 0

  fake.made.length = 0
  fake.holdFolder = null

  temp.folder = await mkdtemp(join(tmpdir(), 'hyper-claude-index-test-'))
  vi.stubEnv('TMPDIR', temp.folder)
  fake.path = join(temp.folder, 'claude-fake')
  await writeFile(fake.path, '')
  await utimes(fake.path, 100, 100)
})

afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetFakeProc()
  vi.unstubAllEnvs()
  await rm(temp.folder, { recursive: true, force: true })
})

test("a probe whose return() settles while Claude still runs keeps its folder past the SDK's 2 s, until the child exits", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const exit = holdClaudeExit()
  const status = watchSettled(statusOf(create().account))
  try {
    expect(await until(() => status.settled)).toBe(true)
    const folder = fake.probes[0]?.seen.cwd ?? ''
    setTimeout(exit.release, 5_000)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(fake.removalsAsked).toEqual([])
    expect(existsSync(folder)).toBe(true)

    await vi.advanceTimersByTimeAsync(2_999)
    expect(fake.removalsAsked).toEqual([])
    expect(existsSync(folder)).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(await until(() => !existsSync(folder))).toBe(true)
    expect(fake.removalsAsked).toEqual([folder])
    expect(fake.removedWhileRunning).toEqual([])
    expect(fake.children).toHaveLength(1)
    expect(fake.children[0]?.exited).toBe(true)
  } finally {
    exit.release()
  }
})

test('a sign-in cancelled after its folder exists and before login starts removes the folder and never starts login', async () => {
  fake.signedIn = false
  const held = Promise.withResolvers<void>()
  fake.holdFolder = held.promise
  const provider = create()

  const started = provider.account.signIn
    .start({ signal: new AbortController().signal })
    .then(() => 'started', rejectionReason)
  expect(await until(() => fake.made.length === 1)).toBe(true)
  const folder = fake.made[0] ?? ''
  expect(existsSync(folder)).toBe(true)

  await provider.account.signIn!.cancel()
  held.resolve()

  expect(await started).toBe('cancelled')
  expect(fake.logins).toHaveLength(0)
  expect(await until(() => !existsSync(folder))).toBe(true)
})
