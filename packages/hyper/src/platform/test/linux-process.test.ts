import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { list } from 'radash'
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import {
  identifyProcess,
  identifyProcessWith,
  type ProcessHost,
  readProcessStart
} from '../index.js'
import { createLinuxProcessReader, parseProcStat } from '../linux-process.js'

// Linux identity reads only `/proc`: the boot id from
// `sys/kernel/random/boot_id` and the raw start ticks, field 22 of
// `<pid>/stat`. Nothing is converted to wall-clock time and nothing is
// written anywhere, so a clock step cannot move an identity and no state
// folder is needed. These tests run the reader against a fixture `/proc` on
// any OS; the last ones run against the real one on Linux.

const made: string[] = []
const fifos: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  // Release any snapshot read still blocked opening a FIFO. A non-blocking
  // writer open fails (ENXIO) when no reader is waiting, so it never hangs.
  for (const path of fifos.splice(0)) {
    const writer = await open(
      path,
      constants.O_WRONLY | constants.O_NONBLOCK
    ).catch(() => null)
    await writer?.close()
  }
  for (const path of made.splice(0)) {
    await rm(path, { recursive: true, force: true })
  }
})

const temporaryRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-linux-process-test-'))
  made.push(root)
  return root
}

// A `/proc/<pid>/stat` line. After the command name come state (field 3),
// ppid (4), seventeen fields we do not read (5–21), and starttime (22).
const statLine = (input: {
  pid: number
  command: string
  parent: number
  startTicks: number
}): string =>
  [
    `${input.pid} (${input.command})`,
    'S',
    String(input.parent),
    ...list(1, 17).map(String),
    String(input.startTicks),
    '4194304',
    '256\n'
  ].join(' ')

const writeProcess = async (
  procRoot: string,
  pid: string,
  content: string
): Promise<void> => {
  await mkdir(join(procRoot, pid), { recursive: true })
  await writeFile(join(procRoot, pid, 'stat'), content)
}

type FixtureProcess = { pid: number; parent: number; startTicks: number }

const fixtureProc = async (input: {
  root: string
  name?: string
  /** The boot_id file's exact text; null leaves the file out. */
  bootId?: string | null
  processes?: readonly FixtureProcess[]
}): Promise<string> => {
  const procRoot = join(input.root, input.name ?? 'proc')
  await mkdir(join(procRoot, 'sys', 'kernel', 'random'), { recursive: true })
  const bootId = input.bootId === undefined ? `${bootA}\n` : input.bootId
  if (bootId !== null) {
    await writeFile(
      join(procRoot, 'sys', 'kernel', 'random', 'boot_id'),
      bootId
    )
  }
  for (const entry of input.processes ?? []) {
    await writeProcess(
      procRoot,
      String(entry.pid),
      statLine({ ...entry, command: 'sleep' })
    )
  }
  return procRoot
}

const bootA = 'a1b2c3d4-0000-4000-8000-00000000000a'
const bootB = 'b1b2c3d4-0000-4000-8000-00000000000b'

describe('parseProcStat', () => {
  test('reads ppid and starttime after the last parenthesis of the command', () => {
    // A naive split on the first `)` would read ppid 999 and the wrong
    // starttime; the kernel only guarantees the last `)` closes the name.
    const line = statLine({
      pid: 4321,
      command: 'evil) S 999 (name with spaces',
      parent: 17,
      startTicks: 123_456
    })
    expect(parseProcStat(line)).toEqual({ parent: 17, startTicks: 123_456 })
  })

  const valid = statLine({
    pid: 10,
    command: 'sleep',
    parent: 1,
    startTicks: 500
  })
  const fields = valid
    .slice(valid.lastIndexOf(')') + 2)
    .trim()
    .split(' ')
  const withField = (index: number, value: string): string =>
    `10 (sleep) ${fields.map((field, at) => (at === index ? value : field)).join(' ')}`
})

describe('createLinuxProcessReader: start ticks', () => {
  test('are field 22 as written', async () => {
    const procRoot = await fixtureProc({
      root: await temporaryRoot(),
      processes: [{ pid: 7, parent: 1, startTicks: 12_345 }]
    })
    expect(await createLinuxProcessReader({ procRoot }).startTicks(7)).toBe(
      12_345
    )
  })
})

// The identity steps against a fixture `/proc`. The pid's presence is a
// kill(0) on the real host, so it is given; the boot id and stat are read.
const linuxHostOn = (
  reader: ReturnType<typeof createLinuxProcessReader>
): ProcessHost => ({
  os: 'linux',
  presence: () => 'present',
  bootId: reader.bootId,
  status: async pid => {
    const read = await reader.readStatus(pid)
    return read.ok ? read.value : null
  }
})

describe('Linux identity on a fixture /proc', () => {
  const sleeper = { pid: 4242, parent: 1, startTicks: 12_345 }

  test.each([
    [
      'this boot, the recorded ticks, is alive',
      { bootId: bootA, startTicks: 12_345 },
      'alive'
    ],
    [
      'this boot, other ticks, is dead: the pid was reused',
      { bootId: bootA, startTicks: 12_344 },
      'dead'
    ],
    // After a reboot the same pid can start at the same tick count.
    [
      'another boot, same pid and ticks, is dead',
      { bootId: bootB, startTicks: 12_345 },
      'dead'
    ]
  ])('a record from %s', async (_case, recorded, expected) => {
    const procRoot = await fixtureProc({
      root: await temporaryRoot(),
      processes: [sleeper]
    })
    const reader = createLinuxProcessReader({ procRoot })
    expect(
      await identifyProcessWith(
        { pid: sleeper.pid, ...recorded },
        linuxHostOn(reader)
      )
    ).toBe(expected)
  })
})

const onLinux = process.platform === 'linux'

describe.runIf(onLinux)('the real /proc', () => {
  // These tests start a real process and read the real `/proc`. On a busy
  // machine that can take many seconds, so each gets two minutes, and the
  // child sleeps longer than that so it is alive for the whole test. It is
  // killed when the test finishes.
  // A live child of this process, killed when the test finishes, with the
  // boot id and start ticks read straight from `/proc`.
  const realChild = async (): Promise<{
    pid: number
    bootId: string
    startTicks: number
  }> => {
    const child = spawn('sleep', ['600'], { stdio: 'ignore' })
    onTestFinished(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGKILL')
      await exited
    })
    const pid = child.pid
    if (pid === undefined) throw new Error('sleep did not start')
    const bootId = (
      await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
    ).trim()
    const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'))
    if (stat === null) throw new Error('No stat for a live child')
    return { pid, bootId, startTicks: stat.startTicks }
  }

  test('a real child’s start is this boot’s id and its raw start ticks', async () => {
    const { pid, bootId, startTicks } = await realChild()
    // The expected ticks come from `parseProcStat` too, so equality alone
    // can't say which field was read. A child started after boot is never at
    // tick 0; field 21 (itrealvalue) always is.
    expect(startTicks).toBeGreaterThan(0)
    const start = await readProcessStart(pid)
    expect(start).toEqual({
      status: 'running',
      start: { bootId, startTicks }
    })
    expect(await readProcessStart(pid)).toEqual(start)
  }, 120_000)

  test('a real child is alive at its recorded ticks and dead at others', async () => {
    const { pid, bootId, startTicks } = await realChild()
    expect(await identifyProcess({ pid, bootId, startTicks })).toBe('alive')
    expect(
      await identifyProcess({ pid, bootId, startTicks: startTicks + 1 })
    ).toBe('dead')
  }, 120_000)

  // Lead: Linux identity never touches XDG_STATE_HOME.
  test('reading and identifying a real child writes nothing to the state folder', async () => {
    const stateHome = await temporaryRoot()
    vi.stubEnv('XDG_STATE_HOME', stateHome)
    const { pid, bootId, startTicks } = await realChild()
    expect((await readProcessStart(pid)).status).toBe('running')
    expect(await identifyProcess({ pid, bootId, startTicks })).toBe('alive')
    expect(await readdir(stateHome)).toEqual([])
  }, 120_000)
})
