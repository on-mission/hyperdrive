import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parallel, tryit } from 'radash'
import { errnoCodeOf, isErrno } from './errno.js'

// How Hyper reads a process's identity on Linux: this boot's id, from
// `sys/kernel/random/boot_id`, and the start ticks in `<pid>/stat` (field
// 22), as the kernel wrote them. Both come from `/proc` alone. Neither is
// turned into wall-clock time, so a clock step never moves an identity, and
// nothing is written anywhere, so the identity two Hyper processes read for
// one process is the same whatever their environments.

export type ProcStat = { parent: number; startTicks: number }

/**
 * A stat's state letter (field 3) and process group (field 5) too, each null
 * when it is not that shape. `Z` (zombie: exited, not yet reaped) and `X`
 * (dead) are a process that has stopped, though `kill(pid, 0)` may still
 * reach it.
 */
export type ProcStatus = ProcStat & {
  state: string | null
  group: number | null
}

const wholeNumber = (value: string | undefined): number | null => {
  if (value === undefined || !/^\d+$/u.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

/**
 * The parent pid and start ticks from one `/proc/<pid>/stat` line, or null
 * when the line is not that shape. The command name sits in parentheses and
 * may itself hold spaces and parentheses; only the last `)` closes it, so the
 * fields are read after that.
 */
export const parseProcStat = (text: string): ProcStat | null => {
  const close = text.lastIndexOf(')')
  if (close < 0) return null
  // State (field 3), ppid (4), … starttime (22): ppid is index 1, starttime 19.
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/u)
  const parent = wholeNumber(fields[1])
  const startTicks = wholeNumber(fields[19])
  if (parent === null || startTicks === null) return null
  return { parent, startTicks }
}

/**
 * `parseProcStat`, with the state letter (field 3, index 0 after the
 * command) and process group (field 5, index 2), each null when not that
 * shape. Null exactly when `parseProcStat` is.
 */
const parseProcStatus = (text: string): ProcStatus | null => {
  const stat = parseProcStat(text)
  if (stat === null) return null
  const [state, , group] = text
    .slice(text.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/u)
  return {
    ...stat,
    state: state !== undefined && /^[A-Za-z]$/u.test(state) ? state : null,
    group: wholeNumber(group)
  }
}

/** Whether a stat state letter is a process that has stopped: `Z`, `X`. */
export const isStoppedState = (state: string | null): boolean =>
  state === 'Z' || state === 'X'

/**
 * A boot id as the kernel prints it: a lowercase UUID, 36 characters.
 * Anything else is not a boot id, and is never compared as one.
 */
export const bootIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/**
 * One read under `/proc`: its value, or why it failed, for a failure cause
 * only. `detail` names the read and carries the errno when there is one:
 * `boot id unreadable: EACCES`, `proc stat unreadable: ENOENT`.
 */
export type ProcRead<T> = { ok: true; value: T } | { ok: false; detail: string }

/**
 * One `<pid>/stat` read. `vanished` when the stat is gone (`ENOENT`,
 * `ESRCH`): no process holds that pid at the moment of the read.
 */
export type ProcStatusRead =
  | { ok: true; value: ProcStatus }
  | { ok: false; detail: string; vanished: boolean }

/** One member of a process group: its pid and stat state letter. */
export type LinuxGroupMember = { pid: number; state: string | null }

/**
 * Every process in a group, or why that could not be read whole. Whole or
 * nothing, never partial.
 */
export type LinuxGroupListing =
  | { complete: true; members: readonly LinuxGroupMember[] }
  | { complete: false; reason: string }

export type LinuxProcessReader = {
  /** This boot's id, or null when it cannot be read or is not a UUID. */
  bootId: () => Promise<string | null>
  /** `bootId`, with why it could not be read. */
  readBootId: () => Promise<ProcRead<string>>
  /** `pid`'s raw start ticks, or null when they cannot be read. */
  startTicks: (pid: number) => Promise<number | null>
  /** `startTicks`, with why they could not be read. */
  readStartTicks: (pid: number) => Promise<ProcRead<number>>
  /**
   * `pid`'s state letter, group and start ticks, with why when unread, and
   * whether the stat had vanished.
   */
  readStatus: (pid: number) => Promise<ProcStatusRead>
  /**
   * Every process whose process group (stat field 5) is `group`, by a walk
   * of `/proc`, or why it could not be read whole, within the walk deadline.
   * The walk is shared and paced: a call made within
   * `groupWalkReuseMs` of a walk's start uses that walk, answered or not,
   * so however many groups are checked at once `/proc` is walked at most
   * once per `groupWalkReuseMs`. `waitMs`, when given, caps how long this
   * call waits: a walk that has not answered by then is incomplete for this
   * call, and goes on for later ones.
   */
  groupMembers: (
    group: number,
    options?: { waitMs?: number }
  ) => Promise<LinuxGroupListing>
}

// Reads at once during a snapshot. A busy host has thousands of entries;
// reading them all together would hold as many file descriptors open.
const snapshotParallelism = 8

// A whole snapshot normally takes milliseconds. One `/proc` read that never
// answers must not hold a caller forever.
const defaultSnapshotDeadlineMs = 5_000

// How long one group walk of `/proc` serves later group checks, from its
// start. Stop polls check a group every 50 ms; walking `/proc` that often,
// once per group, is thousands of reads a second on a busy host.
const groupWalkReuseMs = 250

// A failed read's errno (`EACCES`, `ENOENT`, …), or its message when it has
// none: the first thing whoever meets the failure asks.
const failureCode = (error: unknown): string => {
  const code = errnoCodeOf(error)
  if (code !== null) return code
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'failed'
}

const readBootIdFrom = async (procRoot: string): Promise<ProcRead<string>> => {
  const [error, text] = await tryit(() =>
    readFile(join(procRoot, 'sys', 'kernel', 'random', 'boot_id'), 'utf8')
  )()
  if (error !== undefined) {
    return { ok: false, detail: `boot id unreadable: ${failureCode(error)}` }
  }
  const id = text.trim()
  return bootIdPattern.test(id)
    ? { ok: true, value: id }
    : { ok: false, detail: 'boot id unreadable: not a boot id' }
}

const readStatFrom = async (
  procRoot: string,
  pid: number
): Promise<ProcStatusRead> => {
  const [error, text] = await tryit(() =>
    readFile(join(procRoot, String(pid), 'stat'), 'utf8')
  )()
  if (error !== undefined) {
    return {
      ok: false,
      detail: `proc stat unreadable: ${failureCode(error)}`,
      vanished: isErrno(error, 'ENOENT') || isErrno(error, 'ESRCH')
    }
  }
  const stat = parseProcStatus(text)
  return stat === null
    ? { ok: false, detail: 'proc stat unreadable: unparsed', vanished: false }
    : { ok: true, value: stat }
}

const valueOrNull = <T>(read: ProcRead<T>): T | null =>
  read.ok ? read.value : null

/**
 * Every readable process's stat from one walk of `/proc`, or why the walk is
 * incomplete. Whole or nothing, never partial.
 */
type StatsWalk =
  | { complete: true; stats: ReadonlyMap<number, ProcStatus> }
  | { complete: false; reason: string }

export const createLinuxProcessReader = (input: {
  procRoot: string
  snapshotDeadlineMs?: number
}): LinuxProcessReader => {
  const { procRoot } = input
  const deadlineMs = input.snapshotDeadlineMs ?? defaultSnapshotDeadlineMs

  const readBootId = (): Promise<ProcRead<string>> => readBootIdFrom(procRoot)

  const bootId = async (): Promise<string | null> =>
    valueOrNull(await readBootId())

  const readStartTicks = async (pid: number): Promise<ProcRead<number>> => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return { ok: false, detail: 'proc stat unreadable: invalid pid' }
    }
    const stat = await readStatFrom(procRoot, pid)
    return stat.ok ? { ok: true, value: stat.value.startTicks } : stat
  }

  const startTicks = async (pid: number): Promise<number | null> =>
    valueOrNull(await readStartTicks(pid))

  const readStatus = async (pid: number): Promise<ProcStatusRead> => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return {
        ok: false,
        detail: 'proc stat unreadable: invalid pid',
        vanished: false
      }
    }
    return readStatFrom(procRoot, pid)
  }

  // Every readable process's stat, by one walk of `/proc`. A pid that
  // exited mid-walk can be skipped. A failed read can hide a live child or
  // an ancestor on the path to it, so it makes the walk incomplete. Null
  // once `cut` expired.
  const walkStats = async (cut: {
    expired: boolean
  }): Promise<StatsWalk | null> => {
    const [error, names] = await tryit(() => readdir(procRoot))()
    if (error !== undefined) {
      return {
        complete: false,
        reason: `proc unlisted: ${failureCode(error)}`
      }
    }
    const pids = names.flatMap(name => {
      const pid = wholeNumber(name)
      return pid === null ? [] : [pid]
    })
    const read = await parallel(snapshotParallelism, pids, async pid => ({
      pid,
      stat: cut.expired ? null : await readStatFrom(procRoot, pid)
    }))
    if (cut.expired) return null
    const stats = new Map<number, ProcStatus>()
    for (const { pid, stat } of read) {
      if (stat === null) continue
      if (!stat.ok) {
        if (stat.vanished) continue
        return { complete: false, reason: `pid ${pid}: ${stat.detail}` }
      }
      stats.set(pid, stat.value)
    }
    return { complete: true, stats }
  }

  const pastDeadline = {
    complete: false,
    reason: `proc walk passed its ${deadlineMs} ms deadline`
  } as const

  // `work`'s answer, or `pastDeadline` when it is still walking at the
  // deadline: the walk is cut, and what it read is dropped.
  const withinDeadline = async <T>(
    work: (cut: { expired: boolean }) => Promise<T | null>
  ): Promise<T | typeof pastDeadline> => {
    const cut = { expired: false }
    const timer: { current: NodeJS.Timeout | undefined } = {
      current: undefined
    }
    const expired = new Promise<null>(resolve => {
      timer.current = setTimeout(() => {
        cut.expired = true
        resolve(null)
      }, deadlineMs)
    })
    const walked = await Promise.race([work(cut), expired])
    clearTimeout(timer.current)
    return walked ?? pastDeadline
  }

  // The group walk every group check shares: the latest, while it started
  // under `groupWalkReuseMs` ago. One stamped in the future (the clock
  // stepped back, or a fake clock restarted) is never reused, nor is one
  // started too long ago, so a walk that never answers holds no later check.
  const walkAll = (): Promise<StatsWalk> => withinDeadline(walkStats)

  const shared: {
    walk: { startedAt: number; stats: ReturnType<typeof walkAll> } | null
  } = { walk: null }

  const sharedWalk = (): ReturnType<typeof walkAll> => {
    const now = Date.now()
    const last = shared.walk
    if (last !== null) {
      const ageMs = now - last.startedAt
      if (ageMs >= 0 && ageMs < groupWalkReuseMs) return last.stats
    }
    const stats = walkAll()
    shared.walk = { startedAt: now, stats }
    return stats
  }

  // `walk`'s answer, or incomplete when it has not answered within `waitMs`.
  const answeredWithin = async <T>(
    walk: Promise<T>,
    waitMs: number | undefined
  ): Promise<T | { complete: false; reason: string }> => {
    if (waitMs === undefined) return walk
    const timer: { current: NodeJS.Timeout | undefined } = {
      current: undefined
    }
    const unanswered = new Promise<{ complete: false; reason: string }>(
      resolve => {
        timer.current = setTimeout(
          () =>
            resolve({
              complete: false,
              reason: `proc walk unanswered within ${waitMs} ms`
            }),
          Math.max(0, waitMs)
        )
      }
    )
    const answer = await Promise.race([walk, unanswered])
    clearTimeout(timer.current)
    return answer
  }

  // A group's members: every stat whose group is `group`. A stat whose
  // group could not be read may be a member, so the list is incomplete.
  const groupMembers = async (
    group: number,
    options: { waitMs?: number } = {}
  ): Promise<LinuxGroupListing> => {
    const walked = await answeredWithin(sharedWalk(), options.waitMs)
    if (!walked.complete) return { complete: false, reason: walked.reason }
    const members: LinuxGroupMember[] = []
    for (const [pid, stat] of walked.stats) {
      if (stat.group === null) {
        return { complete: false, reason: `pid ${pid}: group unparsed` }
      }
      if (stat.group === group) members.push({ pid, state: stat.state })
    }
    return { complete: true, members }
  }

  return {
    bootId,
    readBootId,
    startTicks,
    readStartTicks,
    readStatus,
    groupMembers
  }
}
