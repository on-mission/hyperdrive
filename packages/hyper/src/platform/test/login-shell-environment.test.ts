import type * as ChildProcess from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type * as Os from 'node:os'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import { sleep, tryit } from 'radash'
import { afterEach, expect, test, vi } from 'vitest'
import {
  antigravityProcessEnvironment,
  removedNames,
  removedPrefixes
} from '../../providers/antigravity/environment.js'
import {
  ClaudeEnvironment,
  claudeRemovedEnvironmentNames
} from '../../providers/claude/environment.js'
import {
  codexBillingEnvironmentNames,
  codexProcessEnvironment
} from '../../providers/codex/environment.js'
import { startAttached } from '../index.js'
import {
  createLoginShellEnvironmentReader,
  loginShellEnvironment
} from '../login-shell-environment.js'

const received = vi.hoisted(
  (): {
    enabled: boolean
    closed: boolean
    streams: Array<{ fd: number; text: string }>
  } => ({ enabled: false, closed: false, streams: [] })
)

// Off unless a test opts in. `userShell`: the shell the user record names,
// or null for the real record. `refuseSpawn`: no program starts; `spawn`
// throws, and only the shell the reader asked for is recorded in `shells`.
const seen = vi.hoisted(() => ({
  userShell: null as string | null,
  refuseSpawn: false,
  shells: [] as string[]
}))

vi.mock('node:os', async importOriginal => {
  const original = await importOriginal<typeof Os>()
  return {
    ...original,
    userInfo: (...args: Parameters<typeof original.userInfo>) =>
      seen.userShell === null
        ? original.userInfo(...args)
        : { ...original.userInfo(), shell: seen.userShell }
  }
})

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof ChildProcess>()
  return {
    ...original,
    spawn: (...args: Parameters<typeof original.spawn>) => {
      if (seen.refuseSpawn) {
        const [, argv] = args
        if (Array.isArray(argv) && typeof argv[2] === 'string')
          seen.shells.push(argv[2])
        throw Object.assign(new Error('spawn refused by the test'), {
          code: 'ENOENT'
        })
      }
      const child = original.spawn(...args)
      if (!received.enabled || args[0] !== '/bin/bash') return child
      for (const [fd, stream] of child.stdio.entries()) {
        if (!(stream instanceof Readable)) continue
        const entry = { fd, text: '' }
        received.streams.push(entry)
        stream.on('data', (chunk: Buffer | string) => {
          entry.text += String(chunk)
        })
      }
      child.once('close', () => {
        received.closed = true
      })
      return child
    }
  }
})

const roots: string[] = []
const holds: { release: () => void }[] = []
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

afterEach(async () => {
  vi.unstubAllEnvs()
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
  received.enabled = false
  received.closed = false
  received.streams.length = 0
  seen.userShell = null
  seen.refuseSpawn = false
  seen.shells.length = 0
  vi.restoreAllMocks()
  for (const hold of holds) hold.release()
  holds.length = 0
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.length = 0
})

const shell = async (
  body: string
): Promise<{ root: string; shellPath: string }> => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-login-path-'))
  roots.push(root)
  const shellPath = join(root, 'shell')
  await writeFile(shellPath, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  await chmod(shellPath, 0o700)
  return { root, shellPath }
}

// These waits are on real shells and the processes they start. On a busy
// machine one start alone can take many seconds, so each wait gets two
// minutes, and each test enough for all of its waits in a row. A healthy run
// ends as soon as the processes answer.
const processWaitMs = 120_000
const testTimeoutMs = 600_000

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = processWaitMs
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Condition was not reached')
    await sleep(20)
  }
}

const groupExists = (pid: number): boolean => {
  const [error] = tryit(() => process.kill(-pid, 0))()
  return error === undefined
}

const processExists = (pid: number): boolean => {
  const [error] = tryit(() => process.kill(pid, 0))()
  return error === undefined
}

const readPid = async (pidFile: string): Promise<number> => {
  const ready = { pid: 0 }
  await waitFor(async () => {
    const [error, value] = await tryit(() => readFile(pidFile, 'utf8'))()
    if (error !== undefined) return false
    if (!/^[1-9]\d*$/.test(value)) return false
    const pid = Number(value)
    if (!Number.isSafeInteger(pid)) return false
    ready.pid = pid
    return true
  })
  return ready.pid
}

test.skipIf(process.platform === 'win32')(
  'reads PATH while profile output stays out of every child stream',
  async () => {
    const canary = 'HYPER_PROFILE_OUTPUT_CANARY'
    const { shellPath } = await shell(
      `[ "$1" = '-ilc' ] || exit 9; printf '${canary} before\\n'; printf '${canary} before\\n' >&2; PATH='${join(tmpdir(), 'shell-first')}${delimiter}/usr/bin'; export PATH; printf '${canary} after\\n'; printf '${canary} after\\n' >&2; eval "$2"`
    )
    const reports: string[] = []
    const reader = createLoginShellEnvironmentReader({
      shellPath
    })
    received.enabled = true
    const hold = reader.hold(line => reports.push(line))
    holds.push(hold)
    await hold.firstRead()
    await waitFor(() => received.closed)
    expect(reader.environment()?.['PATH']).toBe(
      `${join(tmpdir(), 'shell-first')}${delimiter}/usr/bin`
    )
    expect(received.streams.some(stream => stream.fd === 3)).toBe(true)
    expect(
      received.streams.every(stream => !stream.text.includes(canary))
    ).toBe(true)
    expect(reports).toEqual([])
    expect(reader.isOn()).toBe(true)
    hold.release()
  },
  testTimeoutMs
)

test.skipIf(process.platform === 'win32')(
  'THE ORDER: merge the shell environment before every provider cleans it',
  async () => {
    const antigravityNames = [
      ...removedNames,
      ...removedPrefixes.map(prefix => `${prefix}SYNTHETIC`)
    ]
    const names = [
      ...new Set([
        ...claudeRemovedEnvironmentNames,
        ...codexBillingEnvironmentNames,
        ...antigravityNames
      ])
    ]
    const { shellPath } = await shell(
      `PATH='/shell/bin:/usr/bin'; export PATH\nHYPER_ORDINARY='present'; export HYPER_ORDINARY\n${names.map(name => `export ${name}='synthetic'`).join('\n')}\neval "$2"`
    )
    const reader = createLoginShellEnvironmentReader({
      shellPath
    })
    const hold = reader.hold(() => undefined)
    holds.push(hold)
    await hold.firstRead()
    const answer = reader.environment()
    expect(answer?.['HYPER_ORDINARY']).toBe('present')
    vi.spyOn(loginShellEnvironment, 'environment').mockReturnValue(answer)
    vi.spyOn(loginShellEnvironment, 'isOn').mockReturnValue(true)
    const environments = [
      {
        env: ClaudeEnvironment.forSession(
          ClaudeEnvironment.base({ clientName: 'test' })
        ),
        removed: claudeRemovedEnvironmentNames
      },
      {
        env: codexProcessEnvironment({ clientName: 'test' }),
        removed: codexBillingEnvironmentNames
      },
      {
        env: antigravityProcessEnvironment(),
        removed: antigravityNames
      }
    ]
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    if (platform === undefined) throw new Error('Missing platform descriptor')
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    try {
      for (const { env, removed } of environments) {
        expect(env['HYPER_ORDINARY']).toBe('present')
        for (const name of removed)
          expect(Object.hasOwn(env, name), name).toBe(false)
        const child = await startAttached({
          argv: [
            process.execPath,
            '-e',
            'const names=JSON.parse(process.argv[1]); process.stdout.write(names.some(name=>Object.hasOwn(process.env,name)) || process.env.HYPER_ORDINARY!=="present" ? "bad" : "ok")',
            JSON.stringify(removed)
          ],
          env
        })
        const chunks: string[] = []
        for await (const chunk of child.stdout) chunks.push(String(chunk))
        expect((await child.exited).status).toBe(0)
        expect(chunks.join('')).toBe('ok')
      }
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  },
  testTimeoutMs
)

test.skipIf(process.platform === 'win32')(
  'waits for a hanging profile until its hold is released',
  async () => {
    const { root, shellPath } = await shell('')
    const pidFile = join(root, 'pid')
    await writeFile(
      shellPath,
      `#!/bin/sh\ntrap '' TERM\nprintf '%s' "$$" > '${pidFile}'\nwhile :; do /bin/sleep 1; done\n`,
      { mode: 0o700 }
    )
    const reports: string[] = []
    const reader = createLoginShellEnvironmentReader({
      shellPath
    })
    const hold = reader.hold(line => reports.push(line))
    holds.push(hold)
    const pid = await readPid(pidFile)
    let settled = false
    const waiting = hold.firstRead()
    void waiting.then(() => {
      settled = true
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    hold.release()
    await waiting
    expect(reader.environment()).toBeNull()
    expect(reports).toEqual([])
    await waitFor(() => !groupExists(pid))
  },
  testTimeoutMs
)

test.skipIf(process.platform === 'win32')(
  'release kills the process group of a read still waiting for its answer',
  async () => {
    const { root, shellPath } = await shell('')
    const pidFile = join(root, 'pid')
    await writeFile(
      shellPath,
      `#!/bin/sh\nprintf '%s' "$$" > '${pidFile}'\nwhile :; do /bin/sleep 1; done\n`,
      { mode: 0o700 }
    )
    const reports: string[] = []
    const reader = createLoginShellEnvironmentReader({
      shellPath
    })
    const hold = reader.hold(line => reports.push(line))
    holds.push(hold)
    const pid = await readPid(pidFile)
    try {
      hold.release()
      await waitFor(() => !groupExists(pid))
      expect(reports).toEqual([])
    } finally {
      if (processExists(pid)) process.kill(pid, 'SIGKILL')
    }
  },
  testTimeoutMs
)
