import type * as FsPromises from 'node:fs/promises'
import { list } from 'radash'
import { vi } from 'vitest'

// An in-memory `/proc` for tests that run the platform module's own Linux
// reader, the one bound to the real `/proc`, on any host. A test file mocks
// `node:fs/promises` with `fakeProcFs(actual)`: while `fakeProc.active`, a
// read under `/proc` answers from this state; every other path is the real
// file system.
//
//   vi.mock('node:fs/promises', async importOriginal => {
//     const actual = await importOriginal<typeof FsPromises>()
//     const { fakeProcFs } = await import('<path>/test/fake-proc.js')
//     return { ...actual, ...fakeProcFs(actual) }
//   })

type Errno = NodeJS.ErrnoException

/** The errors the fake `/proc` answers with. */
type FakeErrno = 'EACCES' | 'ENOENT' | 'EIO'

const errnoNumbers: Record<FakeErrno, number> = {
  EACCES: -13,
  ENOENT: -2,
  EIO: -5
}

const errnoText: Record<FakeErrno, string> = {
  EACCES: 'permission denied',
  ENOENT: 'no such file or directory',
  EIO: 'i/o error'
}

/** A Node file-system error, as `fs/promises` rejects with one. */
export const errnoError = (
  code: FakeErrno,
  syscall: 'open' | 'scandir',
  path: string
): Errno =>
  Object.assign(
    new Error(`${code}: ${errnoText[code]}, ${syscall} '${path}'`),
    { code, errno: errnoNumbers[code], syscall, path }
  )

/**
 * One fake process. `state` is the stat state letter (`S` unless given; `Z`
 * is a zombie: exited, not yet reaped, still answering `kill(pid, 0)`).
 * `group` is its process group (stat field 5; 1 unless given). A string is
 * written into the stat as it is: one that is not a number is a group that
 * does not parse, and no `kill(-pgid, …)` reaches it.
 */
export type FakeProcess = {
  pid: number
  parent: number
  startTicks: number
  state?: string
  group?: number | string
}

export const fakeBootId = 'a1b2c3d4-0000-4000-8000-00000000000a'

type FakeProcState = {
  active: boolean
  /** The boot_id file's text, or the error reading it rejects with. */
  bootId: string | Errno
  /** The pids `/proc` lists, or the error listing it rejects with. */
  listing: readonly number[] | Errno
  /** Each pid's stat text, or the error reading it rejects with. */
  stats: Map<number, string | Errno>
  /** Every `<pid>/stat` read never answers: a hung `/proc`. */
  hangStats: boolean
  /** How many times `/proc` itself was listed: once per full walk. */
  listings: number
  /** How many times each pid's stat was read. */
  statReads: Map<number, number>
  /** Listing `/proc` answers this many ms late (by timer); 0 is at once. */
  listingDelayMs: number
  /**
   * A `<pid>/stat` read of each pid here answers this many ms late (by
   * timer), read at the moment it is asked; every other pid's at once.
   */
  statDelayMs: ReadonlyMap<number, number>
  /**
   * Runs once a `<pid>/stat` read has its answer and before the reader sees
   * it: what changes here happens between the read and whatever the reader
   * does next with it.
   */
  afterStatRead: ((pid: number) => void) | null
}

export const fakeProc: FakeProcState = {
  active: false,
  bootId: `${fakeBootId}\n`,
  listing: [],
  stats: new Map(),
  hangStats: false,
  listings: 0,
  statReads: new Map(),
  listingDelayMs: 0,
  statDelayMs: new Map(),
  afterStatRead: null
}

/** Back to inactive: every read goes to the real file system. */
export const resetFakeProc = (): void => {
  fakeProc.active = false
  fakeProc.bootId = `${fakeBootId}\n`
  fakeProc.listing = []
  fakeProc.stats = new Map()
  fakeProc.hangStats = false
  fakeProc.listings = 0
  fakeProc.statReads = new Map()
  fakeProc.listingDelayMs = 0
  fakeProc.statDelayMs = new Map()
  fakeProc.afterStatRead = null
}

// A `/proc/<pid>/stat` line: state, ppid, pgrp, sixteen more fields,
// starttime. Unless given, pgrp is 1, as it always was here.
export const procStatLine = (entry: FakeProcess): string =>
  [
    `${entry.pid} (sleep)`,
    entry.state ?? 'S',
    String(entry.parent),
    String(entry.group ?? 1),
    ...list(2, 17).map(String),
    String(entry.startTicks),
    '4194304',
    '256\n'
  ].join(' ')

/** Lists `processes` under `/proc`, each with a readable stat. */
export const listFakeProcesses = (processes: readonly FakeProcess[]): void => {
  fakeProc.listing = processes.map(entry => entry.pid)
  fakeProc.stats = new Map(
    processes.map(entry => [entry.pid, procStatLine(entry)])
  )
}

const answer = <T>(value: T | Errno): Promise<T> =>
  value instanceof Error ? Promise.reject(value) : Promise.resolve(value)

const procPath = (path: unknown): string | null =>
  fakeProc.active &&
  typeof path === 'string' &&
  (path === '/proc' || path.startsWith('/proc/'))
    ? path
    : null

const readProcFile = (path: string): Promise<string> => {
  if (path === '/proc/sys/kernel/random/boot_id') return answer(fakeProc.bootId)
  const stat = /^\/proc\/(\d+)\/stat$/u.exec(path)
  if (stat?.[1] !== undefined) {
    const pid = Number(stat[1])
    fakeProc.statReads.set(pid, (fakeProc.statReads.get(pid) ?? 0) + 1)
    if (fakeProc.hangStats) return new Promise<string>(() => undefined)
    const read = answer(
      fakeProc.stats.get(pid) ?? errnoError('ENOENT', 'open', path)
    )
    fakeProc.afterStatRead?.(pid)
    const delayMs = fakeProc.statDelayMs.get(pid) ?? 0
    if (delayMs === 0) return read
    return new Promise(resolve => setTimeout(resolve, delayMs)).then(() => read)
  }
  return Promise.reject(errnoError('ENOENT', 'open', path))
}

/** `readFile` and `readdir` that answer from `fakeProc` under `/proc`. */
export const fakeProcFs = (actual: typeof FsPromises) => ({
  readFile: (path: unknown, ...rest: unknown[]): Promise<unknown> => {
    const proc = procPath(path)
    if (proc === null)
      return Reflect.apply(actual.readFile, actual, [path, ...rest])
    return readProcFile(proc)
  },
  readdir: (path: unknown, ...rest: unknown[]): Promise<unknown> => {
    const proc = procPath(path)
    if (proc === null)
      return Reflect.apply(actual.readdir, actual, [path, ...rest])
    if (proc !== '/proc') {
      return Promise.reject(errnoError('ENOENT', 'scandir', proc))
    }
    fakeProc.listings += 1
    const listing = fakeProc.listing
    if (listing instanceof Error) return Promise.reject(listing)
    const names = [...listing.map(String), 'self', 'sys', 'uptime']
    const delayMs = fakeProc.listingDelayMs
    if (delayMs === 0) return Promise.resolve(names)
    return new Promise(resolve => setTimeout(() => resolve(names), delayMs))
  }
})

/** A signal a faked `process.kill` was asked to send. */
export type SentSignal = { target: number; signal: NodeJS.Signals }

/**
 * On a faked Linux, a stranger now holds `pid`: it started at `startTicks`,
 * leads no process group of its own, and ignores every signal, unless
 * `exitsOnSignal`: then the first signal that reaches it ends it, and it
 * leaves `/proc` and the process table, so a stop that wrongly signals it
 * ends at once rather than after its grace. `kill` reaches only the
 * stranger, by its pid or by its group; every other target is ESRCH, so no
 * real process is ever signalled. `sent` is every signal sent, signal 0
 * aside. `restore` puts `process.platform` and `kill` back; the caller still
 * resets the fake `/proc` with `resetFakeProc`. A caller that already
 * pretends Linux its own way passes `pretendLinux: false`.
 */
export const strangerHoldsPid = (
  pid: number,
  startTicks: number,
  options: { pretendLinux?: boolean; exitsOnSignal?: boolean } = {}
): { sent: SentSignal[]; restore: () => void } => {
  const platform =
    options.pretendLinux === false
      ? null
      : vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  fakeProc.active = true
  const group = pid + 100
  listFakeProcesses([{ pid, parent: 1, startTicks, group }])
  const stranger = { running: true }
  const sent: SentSignal[] = []
  const kill = vi
    .spyOn(process, 'kill')
    .mockImplementation((target, signal = 'SIGTERM') => {
      if (!stranger.running || (target !== pid && target !== -group)) {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' })
      }
      if (signal === 0) return true
      sent.push({ target, signal: signal as NodeJS.Signals })
      if (options.exitsOnSignal === true) {
        stranger.running = false
        listFakeProcesses([])
      }
      return true
    })
  return {
    sent,
    restore: () => {
      kill.mockRestore()
      platform?.mockRestore()
    }
  }
}

// A process table behind both `process.kill` and the fake `/proc`, answering
// as the Linux kernel does. A process stays in the table, signalable and
// listed, until it is reaped: a zombie (`state: 'Z'`) still answers
// `kill(pid, 0)` and `kill(-pgid, 0)`, and SIGKILL does nothing to it.
// `kill(-pgid, …)` reaches every process whose `group` is `pgid`, and is
// ESRCH when there is none. `react` is what a process does with a signal it
// is sent; it sees each member of a signalled group. `attempted` is every
// signal asked for, signal 0 aside, whether or not it reached anything.
export type Kernel = {
  delivered: Array<{ target: number; signal: NodeJS.Signals }>
  attempted: Array<{ target: number; signal: NodeJS.Signals }>
  exit: (pid: number) => void
  replace: (entry: FakeProcess) => void
  restore: () => void
}

const esrch = (): NodeJS.ErrnoException =>
  Object.assign(new Error('kill ESRCH'), {
    code: 'ESRCH',
    errno: -3,
    syscall: 'kill'
  })

export const fakeKernel = (
  processes: readonly FakeProcess[],
  react: (pid: number, signal: NodeJS.Signals, kernel: Kernel) => void
): Kernel => {
  const table = new Map(processes.map(entry => [entry.pid, entry]))
  const publish = (): void => {
    listFakeProcesses([...table.values()])
  }
  publish()
  const kill = vi
    .spyOn(process, 'kill')
    .mockImplementation((target, signal = 'SIGTERM') => {
      const members =
        target > 0
          ? [table.get(target)].filter(entry => entry !== undefined)
          : [...table.values()].filter(entry => (entry.group ?? 1) === -target)
      const name = signal as NodeJS.Signals
      if (signal !== 0) kernel.attempted.push({ target, signal: name })
      if (members.length === 0) throw esrch()
      if (signal === 0) return true
      kernel.delivered.push({ target, signal: name })
      for (const member of members) react(member.pid, name, kernel)
      return true
    })
  const kernel: Kernel = {
    delivered: [],
    attempted: [],
    exit: pid => {
      table.delete(pid)
      publish()
    },
    replace: entry => {
      table.set(entry.pid, entry)
      publish()
    },
    restore: () => kill.mockRestore()
  }
  return kernel
}
