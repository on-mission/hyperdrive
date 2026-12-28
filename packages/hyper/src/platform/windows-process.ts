import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HyperFailure } from '../failure.js'
import { floorMicros } from './keeper-process.js'
import { requirePid } from './pid.js'
import {
  type PowerShellRead,
  runPowerShell,
  unreadableOutput
} from './powershell.js'

// `readWindowsStart`'s answer; `detail` says why a start is unreadable.
export type WindowsStartRead =
  | { status: 'running'; start: { created: string } }
  | { status: 'unreadable'; detail?: string }

// Windows reads the creation time through CIM, in whole microseconds as a
// FILETIME decimal. No output is unreadable, never "dead". `detail` carries
// PowerShell's stderr and exit code.
export const readWindowsStart = async (
  pid: number
): Promise<WindowsStartRead> => {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unreadable' }
  const read = await runPowerShell(
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToFileTimeUtc() }`
  )
  if (!read.ok) return { status: 'unreadable', detail: read.detail }
  const created = read.stdout.trim()
  if (created === '') return { status: 'unreadable', detail: 'no such process' }
  if (!/^\d+$/u.test(created)) {
    return { status: 'unreadable', detail: unreadableOutput(read) }
  }
  return { status: 'running', start: { created } }
}

/** A process as CIM lists it: `created` as `ProcessStart` records it. */
export type WindowsProcess = {
  pid: number
  parentPid: number
  created: string
}

/** Every process CIM lists, read whole, or why it could not be. */
export type WindowsSnapshot =
  | { complete: true; processes: readonly WindowsProcess[] }
  | { complete: false; detail: string }

const windowsSnapshotScript =
  'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" }'

// One line per process: `pid parentPid created`. A line that does not parse
// makes the listing incomplete, as for `ps`: skipping it could miss part of a
// tree.
const parseWindowsSnapshot = (read: PowerShellRead): WindowsSnapshot => {
  if (!read.ok) return { complete: false, detail: read.detail }
  const processes: WindowsProcess[] = []
  for (const line of read.stdout.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    const [, pid, parentPid, created] =
      /^(\d+) (\d+) (\d+)$/u.exec(line.trim()) ?? []
    if (pid === undefined || parentPid === undefined || created === undefined) {
      return { complete: false, detail: `a CIM line did not parse: ${line}` }
    }
    processes.push({ pid: Number(pid), parentPid: Number(parentPid), created })
  }
  return processes.length === 0
    ? { complete: false, detail: 'CIM listed no process' }
    : { complete: true, processes }
}

export const readWindowsSnapshot = async (): Promise<WindowsSnapshot> =>
  parseWindowsSnapshot(await runPowerShell(windowsSnapshotScript))

// FILETIME decimals compare by length, then by digit: no number holds them.
const createdAfter = (a: string, b: string): boolean =>
  a.length === b.length ? a > b : a.length > b.length

/**
 * The pids of the tree `leaderPid` leads on Windows, which has no process
 * groups and does not re-parent an orphan. The leader is a member while its
 * `created` still equals `leaderStart` (floored to whole microseconds); a
 * process is a member when its parent is one and it was created after that
 * parent, which rules out a child that only shares a reused pid. A leader
 * that is gone leaves its children members, bounded by the creation time of
 * whatever process now holds its pid. With `leaderStart` null nothing is
 * known of the leader's own start, so a live leader counts and a gone one's
 * direct children count: for a check that must never say "gone" wrongly,
 * not for a kill.
 */
export const windowsTreeMembers = (
  leaderPid: number,
  leaderStart: string | null,
  processes: readonly WindowsProcess[]
): number[] => {
  const recorded = leaderStart === null ? null : floorMicros(leaderStart)
  const holder = processes.find(item => item.pid === leaderPid)
  const leaderLives =
    holder !== undefined && (recorded === null || holder.created === recorded)
  // A different process now holds the pid: its own children are not ours.
  const strangerSince =
    holder !== undefined && !leaderLives ? holder.created : null
  const members = leaderLives ? [leaderPid] : []
  const queue = [{ pid: leaderPid, created: recorded }]
  for (const parent of queue) {
    for (const child of processes) {
      if (child.parentPid !== parent.pid || members.includes(child.pid))
        continue
      if (child.pid === parent.pid) continue
      const afterParent =
        parent.created === null || createdAfter(child.created, parent.created)
      const beforeStranger =
        parent.pid !== leaderPid ||
        strangerSince === null ||
        createdAfter(strangerSince, child.created)
      if (!afterParent || !beforeStranger) continue
      members.push(child.pid)
      queue.push({ pid: child.pid, created: child.created })
    }
  }
  return members
}

const execFileText = promisify(execFile)

// Ends the listed pids, in order, at once: Windows has no SIGTERM, and `/F`
// is the only stop `taskkill` gives a program with no window to close. Never
// `/T`: it follows Windows' parent pids, which can name a reused pid, so it
// could end a stranger. A pid that is already gone is not a failure
// (`taskkill` exit 128, which it also gives when only some were gone).
const taskkill = async (args: readonly string[]): Promise<void> => {
  try {
    await execFileText('taskkill', [...args], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false
    })
  } catch (error) {
    const status =
      error instanceof Error && 'code' in error ? error.code : undefined
    if (status === 128) return
    const stderr =
      error instanceof Error && 'stderr' in error ? String(error.stderr) : ''
    throw new HyperFailure('other', 'The process could not be stopped.', {
      cause: `taskkill exit ${status ?? 'none'}: ${stderr.trim() || String(error)}`
    })
  }
}

const endWindowsProcesses = async (pids: readonly number[]): Promise<void> => {
  for (const pid of pids) requirePid(pid)
  await taskkill(['/F', ...pids.flatMap(pid => ['/PID', String(pid)])])
}

/** What a Windows stop waits on: a pid and its recorded creation time, or null. */
export type WindowsStopTarget = {
  os: 'windows'
  pid: number
  created: string | null
}

/** The Windows stop target for `pid` and the creation time recorded for it. */
export const windowsStopTarget = (
  pid: number,
  created: string | null
): WindowsStopTarget => ({ os: 'windows', pid, created })

/** Whether any of the tree the target leads is left; an unread listing says yes. */
export const windowsTargetRunning = async (
  target: WindowsStopTarget
): Promise<boolean> => {
  const read = await readWindowsSnapshot()
  return (
    !read.complete ||
    windowsTreeMembers(target.pid, target.created, read.processes).length > 0
  )
}

// Ends the tree a Windows target leads. The members come from one listing and
// `windowsTreeMembers`, so a pid that now belongs to a stranger is never
// ended: exactly those members go, by pid, the leader first so it starts no
// more children. With no creation time recorded the leader's own, as the
// listing shows it, is the record; a leader that is gone with none recorded
// leaves nothing that can be told from a stranger. A listing that cannot be
// read names no member, so only the target's own pid is ended, and the wait
// that follows reports what is left. Returns the target to wait on, or null
// when nothing was left to end.
export const endWindowsTreeOf = async (
  target: WindowsStopTarget
): Promise<WindowsStopTarget | null> => {
  requirePid(target.pid)
  const read = await readWindowsSnapshot()
  const created = read.complete
    ? (target.created ??
      read.processes.find(item => item.pid === target.pid)?.created ??
      null)
    : target.created
  if (read.complete) {
    if (created === null) return null
    const members = windowsTreeMembers(target.pid, created, read.processes)
    if (members.length === 0) return null
    await endWindowsProcesses(members)
  } else {
    await endWindowsProcesses([target.pid])
  }
  return { ...target, created }
}
