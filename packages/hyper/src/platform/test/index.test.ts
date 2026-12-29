import type * as ChildProcess from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  errnoError,
  type FakeProcess,
  fakeBootId,
  fakeKernel,
  fakeProc,
  resetFakeProc
} from '../../test/fake-proc.js'
import { linuxStart, otherBootId } from '../../test/process-start-fixtures.js'
import { stopProcess } from '../index.js'

// The real platform module runs here, as Linux or macOS on any host. Only
// the OS boundary is faked, and only for the rows that opt in: `/proc` reads
// (see src/test/fake-proc.ts, off unless `fakeProc.active`) and the child
// processes below. Every other row, the `runShell` ones included, reaches
// the real file system and runs real programs.

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>()
  const { fakeProcFs } = await import('../../test/fake-proc.js')
  return { ...actual, ...fakeProcFs(actual) }
})

const listener = vi.hoisted(() => ({ pid: 1234 }))

vi.mock('../linux-listener.js', () => ({
  createLinuxListenerLookup: () => ({
    find: async () => ({ pid: listener.pid })
  })
}))

// The Linux reader shares one walk of `/proc` between group checks for 250 ms
// from the walk's start, by the clock, and it is one reader for this whole
// file. A fake clock that restarts at the real time puts a later test's
// clock a few real milliseconds after an earlier test's, so whether a walk
// an earlier test started still counts as recent depends on how much real
// time passed between the two tests: on a busy machine a test's last check
// can be answered by that old walk and never walk `/proc` itself. Each fake
// clock here starts an hour after the one before it, so no walk from an
// earlier test is ever recent.
const fakeClock = { startsAt: Date.now() }
const useFreshFakeClock = (): void => {
  fakeClock.startsAt += 3_600_000
  vi.useFakeTimers({ now: fakeClock.startsAt })
}

// Mocked /proc tests use Linux process-group semantics.
const nonLinux = process.platform !== 'linux'

test.skipIf(nonLinux)(
  'Linux Stop waits for a pid without its own process group',
  async () => {
    pretend('linux')
    fakeProc.active = true
    const pid = 1234
    const kernel = fakeKernel(
      [{ pid, parent: 1, startTicks: 100, group: 1200 }],
      (target, signal, own) => {
        if (signal === 'SIGKILL') own.exit(target)
      }
    )
    useFreshFakeClock()
    try {
      const stopped = stopProcess({ pid, start: null })
      await vi.advanceTimersByTimeAsync(5_000)
      await stopped
      expect(kernel.delivered).toEqual([
        { target: pid, signal: 'SIGTERM' },
        { target: pid, signal: 'SIGKILL' }
      ])
    } finally {
      kernel.restore()
      vi.useRealTimers()
    }
  }
)

// Off unless a row opts in.
// `refuse`: nothing runs. `execFile`, callback and promisified alike, fails
// and `spawn` throws; only the attempt is recorded in `ran`.
// `ps.failing`: `/bin/ps` fails the way it does when it cannot read the
// process table. `ps.stdout`: `/bin/ps` succeeds and prints exactly this.
const childProcess = vi.hoisted(() => ({
  refuse: false,
  ran: [] as string[],
  ps: { failing: false, stdout: null as string | null }
}))

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof ChildProcess>()
  const { promisify } = await import('node:util')
  const execFilePromise = promisify(actual.execFile)
  const refused = (): Error =>
    Object.assign(new Error('refused by the test'), { code: 'ENOENT' })
  const psFailed = (): Error =>
    Object.assign(
      new Error(
        'Command failed: /bin/ps -axo pid=,ppid=,lstart=\nps: sysctl: Operation not permitted'
      ),
      { code: 1 }
    )
  // `index.ts` captures `promisify(execFile)` when it loads, which takes
  // `promisify.custom`: the promisified form must refuse too, or a refusing
  // row would quietly reach the real `ps`.
  const execFile = Object.assign(
    (file: string, ...rest: unknown[]): unknown => {
      if (!childProcess.refuse)
        return Reflect.apply(actual.execFile, actual, [file, ...rest])
      childProcess.ran.push(file)
      const callback = rest.at(-1)
      if (typeof callback === 'function')
        queueMicrotask(() => callback(refused()))
      return undefined
    },
    {
      [promisify.custom]: (
        file: string,
        ...rest: unknown[]
      ): Promise<unknown> => {
        if (childProcess.refuse) {
          childProcess.ran.push(file)
          return Promise.reject(refused())
        }
        if (file === '/bin/ps' && childProcess.ps.stdout !== null)
          return Promise.resolve({ stdout: childProcess.ps.stdout, stderr: '' })
        if (file === '/bin/ps' && childProcess.ps.failing)
          return Promise.reject(psFailed())
        return Reflect.apply(execFilePromise, undefined, [file, ...rest])
      }
    }
  )
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    if (!childProcess.refuse) return actual.spawn(...args)
    childProcess.ran.push(args[0])
    throw refused()
  }
  return { ...actual, execFile, spawn }
})

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

afterEach(() => {
  vi.useRealTimers()
  resetFakeProc()
  childProcess.refuse = false
  childProcess.ran.length = 0
  childProcess.ps.failing = false
  childProcess.ps.stdout = null
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
})

// Makes Hyper see `platform` until the test ends.
const pretend = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform
  })
}

type Outcome = { value: unknown } | { error: unknown }

const zombie = (entry: FakeProcess): FakeProcess => ({ ...entry, state: 'Z' })

const settle = (work: Promise<unknown>): Promise<Outcome> =>
  work.then(
    (value): Outcome => ({ value }),
    (error: unknown): Outcome => ({ error })
  )

// stopProcess's whole ladder: SIGTERM, a 5 s grace, SIGKILL, a 1 s check.
const wholeStopMs = 6_100

describe('Linux stopProcess against the kernel’s process table', () => {
  // A group leader that is a zombie still answers `kill(-pgid, 0)`, but so
  // does a member that is alive: that group has not stopped. It is sent
  // SIGKILL, and the stop ends once the member is gone. Mutation check:
  // `some(…)` → `false` in `linuxGroupRunning`, and the group reads as
  // stopped after SIGTERM with its member still running.
  test.skipIf(nonLinux)(
    'a group whose leader is a zombie but whose member lives is sent SIGKILL, and stops once the member dies',
    async () => {
      pretend('linux')
      fakeProc.active = true
      const leader = { pid: 1334, parent: 1, startTicks: 100, group: 1334 }
      const member = { pid: 1335, parent: 1334, startTicks: 101, group: 1334 }
      const kernel = fakeKernel([leader, member], (pid, signal, own) => {
        if (signal === 'SIGTERM' && pid === leader.pid)
          own.replace(zombie(leader))
        if (signal === 'SIGKILL' && pid === member.pid) own.exit(member.pid)
      })
      useFreshFakeClock()
      try {
        const outcome = settle(stopProcess({ pid: leader.pid, start: null }))
        await vi.advanceTimersByTimeAsync(wholeStopMs)
        expect(kernel.delivered).toEqual([
          { target: -leader.pid, signal: 'SIGTERM' },
          { target: -leader.pid, signal: 'SIGKILL' }
        ])
        expect(await outcome).toEqual({ value: undefined })
      } finally {
        kernel.restore()
      }
    }
  )
})

// Linux hands a pid out again once its process is reaped, and a new process
// that leads its own group takes the pgid with it. A stop that read the old
// process's start ticks must never signal the new one: the process it was
// asked to stop is gone, and the stop has ended. Each row uses pgids no
// other row uses, so no shared walk read for an earlier row answers here.
describe('Linux stopProcess never signals a process that took the stopped one’s pid', () => {
  // The last check of the grace reads the old leader as a zombie and waits
  // on the shared `/proc` walk. While the walk is out, the old group is
  // reaped and a new group takes the pgid: a leader with other start ticks,
  // and a live member. The walk sees that group alive; it is not the group
  // asked to stop, and the SIGKILL that would follow reaches only it.
  test.skipIf(nonLinux)(
    'a group replaced while the last check walks `/proc` is stopped, and the replacement is never sent SIGKILL',
    async () => {
      pretend('linux')
      fakeProc.active = true
      const pgid = 1734
      const leader = { pid: pgid, parent: 1, startTicks: 100, group: pgid }
      const member = { pid: 1735, parent: pgid, startTicks: 101, group: pgid }
      // The old group ignores SIGTERM, so it is still running at the deadline.
      const kernel = fakeKernel([leader, member], () => undefined)
      useFreshFakeClock()
      try {
        const outcome = settle(
          stopProcess({ pid: pgid, start: linuxStart(100, fakeBootId) })
        )
        // The grace polls every 50 ms: the last poll is at 4 950 ms, the last
        // check at 5 000 ms. Between them the leader exits (a zombie), and the
        // walk the last check waits on answers 100 ms late.
        await vi.advanceTimersByTimeAsync(4_975)
        kernel.replace(zombie(leader))
        fakeProc.listingDelayMs = 100
        await vi.advanceTimersByTimeAsync(50)
        // Control: the last check read the zombie and its walk is out, with
        // nothing sent past SIGTERM.
        expect(fakeProc.listings, 'walks started before the swap').toBe(1)
        expect(kernel.delivered).toEqual([{ target: -pgid, signal: 'SIGTERM' }])
        kernel.exit(leader.pid)
        kernel.exit(member.pid)
        kernel.replace({ pid: pgid, parent: 1, startTicks: 300, group: pgid })
        kernel.replace({
          pid: 1736,
          parent: pgid,
          startTicks: 301,
          group: pgid
        })
        fakeProc.listingDelayMs = 0
        await vi.advanceTimersByTimeAsync(wholeStopMs)
        expect(
          kernel.delivered.filter(entry => entry.signal === 'SIGKILL')
        ).toEqual([])
        expect(await outcome).toEqual({ value: undefined })
      } finally {
        kernel.restore()
        await vi.runOnlyPendingTimersAsync()
      }
    }
  )

  // The caller recorded its process's start when it started it. By the
  // stop, that process is gone and a new one, with other start ticks, holds
  // the pid: by its group when it leads one, by pid when it does not. The
  // recorded start does not match, so nothing at all is sent.
  test.each([
    { holder: 'leads its own group', group: 1834 },
    { holder: 'leads no group', group: 1800 }
  ])('a stop given the recorded start sends no SIGTERM to a pid now held by a process with other start ticks ($holder)', async ({
    group
  }) => {
    pretend('linux')
    fakeProc.active = true
    const stranger = { pid: 1834, parent: 1, startTicks: 200, group }
    const kernel = fakeKernel([stranger], () => undefined)
    useFreshFakeClock()
    try {
      const outcome = settle(
        stopProcess({ pid: stranger.pid, start: linuxStart(100, fakeBootId) })
      )
      await vi.advanceTimersByTimeAsync(wholeStopMs)
      expect(kernel.delivered).toEqual([])
      expect(await outcome).toEqual({ value: undefined })
    } finally {
      kernel.restore()
      await vi.runOnlyPendingTimersAsync()
    }
  })
})

// A recorded Linux start is a boot id and start ticks. Start ticks count
// from boot, so the same ticks in another boot are another process: a pid
// whose ticks match a start recorded in an earlier boot is not the recorded
// process, and is sent nothing. Control row: the same ticks in this boot.
// A check that cannot be read (the pid's stat, or the boot id, EACCES) is
// not evidence of another process: the recorded pid is still stopped.
const unreadableCheck = {
  stat: (pid: number): void => {
    fakeProc.stats.set(pid, errnoError('EACCES', 'open', `/proc/${pid}/stat`))
  },
  bootId: (): void => {
    fakeProc.bootId = errnoError(
      'EACCES',
      'open',
      '/proc/sys/kernel/random/boot_id'
    )
  }
}
test.for([
  { boot: 'this boot', bootId: fakeBootId, sent: ['SIGTERM'] },
  { boot: 'an earlier boot', bootId: otherBootId, sent: [] },
  {
    boot: 'this boot, its stat unreadable (EACCES),',
    bootId: fakeBootId,
    unreadable: unreadableCheck.stat,
    sent: ['SIGTERM']
  },
  {
    boot: 'this boot, the boot id unreadable (EACCES),',
    bootId: fakeBootId,
    unreadable: unreadableCheck.bootId,
    sent: ['SIGTERM']
  }
])('Linux stopProcess given a start recorded in $boot with the start ticks the pid has now, sends $sent', async ({
  bootId,
  unreadable,
  sent
}, { skip }) => {
  if (nonLinux && sent.length > 0) skip()
  pretend('linux')
  fakeProc.active = true
  const pid = 2234
  const kernel = fakeKernel(
    [{ pid, parent: 1, startTicks: 100, group: pid }],
    (target, signal, own) => {
      if (signal === 'SIGTERM') own.exit(target)
    }
  )
  unreadable?.(pid)
  useFreshFakeClock()
  try {
    const outcome = settle(stopProcess({ pid, start: linuxStart(100, bootId) }))
    await vi.advanceTimersByTimeAsync(wholeStopMs)
    expect(await outcome).toEqual({ value: undefined })
    expect(kernel.attempted).toEqual(
      sent.map(signal => ({ target: -pid, signal }))
    )
  } finally {
    kernel.restore()
    await vi.runOnlyPendingTimersAsync()
  }
})

test
  .skipIf(nonLinux)
  .each([{ when: 'between the read and the signal', between: true }])(
  'a held child whose exit Node has seen ($when) is sent nothing, though a stranger now holds its pid',
  async ({ between }) => {
    pretend('linux')
    fakeProc.active = true
    const pid = 1934
    const child = { pid, parent: process.pid, startTicks: 100, group: pid }
    const stranger = { pid, parent: 1, startTicks: 200, group: pid }
    const kernel = fakeKernel([between ? child : stranger], () => undefined)
    const exit: { seen: () => void } = { seen: () => undefined }
    const exited = new Promise<{ status: number | null; signal: null }>(
      resolve => {
        exit.seen = () => resolve({ status: 0, signal: null })
      }
    )
    if (between) {
      fakeProc.afterStatRead = read => {
        if (read !== pid) return
        fakeProc.afterStatRead = null
        exit.seen()
        kernel.replace(stranger)
      }
    } else {
      exit.seen()
      await exited
    }
    useFreshFakeClock()
    try {
      const outcome = settle(stopProcess({ pid, start: null, exited }))
      await vi.advanceTimersByTimeAsync(wholeStopMs)
      expect(kernel.delivered).toEqual([])
      expect(await outcome).toEqual({ value: undefined })
      // Control: the start ticks were read, so the exit was what stopped it.
      expect(fakeProc.statReads.get(pid)).toBeGreaterThanOrEqual(1)
    } finally {
      kernel.restore()
      await vi.runOnlyPendingTimersAsync()
    }
  }
)
