import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, posix, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import { tryit, unique } from 'radash'
import { z } from 'zod'
import { instantSchema } from '../events/instant.js'
import { HyperFailure, unreachable } from '../failure.js'
import { isErrno } from './errno.js'
import { homeFolder } from './home-folder.js'
import {
  assertSupportedPlatform,
  currentOperatingSystem,
  type HostOperatingSystem,
  hostOperatingSystem,
  hostValue,
  notYetOnWindows
} from './host.js'
import { knownFolders } from './known-folders.js'
import {
  createLinuxListenerLookup,
  type LinuxListenerFinding,
  type LinuxListenerLookup
} from './linux-listener.js'
import {
  bootIdPattern,
  createLinuxProcessReader,
  isStoppedState,
  type ProcStatus
} from './linux-process.js'
import { loginShellEnvironment } from './login-shell-environment.js'
import { requirePid } from './pid.js'
import {
  type Argv,
  powerShellDeferredArgv,
  powerShellTextArgv
} from './powershell.js'
import { dropDeadSessionEnvironment } from './session-environment.js'
import { userStateDirectory } from './user-folders.js'
import {
  findWindowsExecutable,
  findWindowsExplicit
} from './windows-executable.js'
import {
  endWindowsTreeOf,
  readWindowsStart,
  type WindowsStopTarget,
  windowsStopTarget,
  windowsTargetRunning
} from './windows-process.js'

export type { ErrnoCode } from './errno.js'
export { isErrno } from './errno.js'
export {
  assertSupportedPlatform,
  currentHost,
  everyHost,
  type HostOperatingSystem,
  type HostTarget,
  hostIn,
  hostOperatingSystem,
  hostPlatformTag,
  hostTargetSchema,
  hostValue,
  type InstallPlatform,
  installMethodFor,
  installPlatformSchema,
  isSupportedPlatform,
  keeperBinaryName,
  keeperLaunchKind,
  localListenAddress,
  localSocketRoot,
  localSocketsHalfClose,
  notYetOnWindows,
  prepareSocketRoot
} from './host.js'
export { type Argv, powerShellArgv } from './powershell.js'
export { dropDeadSessionEnvironment } from './session-environment.js'
export { defaultDataDirectory, userStateDirectory } from './user-folders.js'
export {
  readWindowsSnapshot,
  readWindowsStart,
  type WindowsProcess,
  type WindowsSnapshot,
  windowsTreeMembers
} from './windows-process.js'

const processStopWaitMs = 5_000
const processStopPollMs = 50

const delay = (ms: number): Promise<void> =>
  new Promise(resolveDelay => {
    setTimeout(resolveDelay, ms)
  })

// Linux reads process identity from `/proc` alone: the boot id and a
// process's raw start ticks. The reader keeps no state.
const linuxProcesses = createLinuxProcessReader({ procRoot: '/proc' })

const isFile = (filePath: string): boolean => {
  const [statError, stat] = tryit(() => statSync(filePath))()
  return statError === undefined && stat !== undefined && stat.isFile()
}

const isExecutableFile = (filePath: string): boolean => {
  if (!isFile(filePath)) return false
  const [accessError] = tryit(() => accessSync(filePath, constants.X_OK))()
  return accessError === undefined
}

/** What `findExecutableIn` reads of the machine, so a test can name its own. */
export type ExecutableHost = {
  os: HostOperatingSystem
  /** The `PATH` value, unsplit; read only when the search needs it. */
  readonly path: string | undefined
  home: string
  isFile: (filePath: string) => boolean
  isExecutable: (filePath: string) => boolean
}

const findUnixExecutable = (
  input: { name: string; homeFolders?: readonly string[] },
  host: ExecutableHost
): string => {
  // The PATH a vendor process gets, so the program found here is the one the
  // user's own terminal runs.
  const vendorFolders = (input.homeFolders ?? []).map(folder =>
    homeFolder(folder, host.home, posix)
  )
  const folders = [
    ...(host.path?.split(posix.delimiter) ?? []),
    ...knownFolders({ os: host.os, home: host.home }),
    ...vendorFolders
  ]
  for (const folder of folders) {
    if (folder.length === 0) continue
    const candidate = posix.join(folder, input.name)
    if (host.isExecutable(candidate)) return candidate
  }
  throw new HyperFailure('not-installed', 'The executable was not found.')
}

/** `findExecutable` against the given machine reads. */
export const findExecutableIn = (
  input: {
    name: string
    explicitPath?: string
    homeFolders?: readonly string[]
  },
  host: ExecutableHost
): string => {
  const windows = host.os === 'windows'
  if (input.explicitPath !== undefined) {
    if (windows) return findWindowsExplicit(input.explicitPath, host)
    const filePath = isAbsolute(input.explicitPath)
      ? input.explicitPath
      : resolve(input.explicitPath)
    if (!host.isExecutable(filePath)) {
      throw new HyperFailure('not-installed', 'The executable was not found.')
    }
    return filePath
  }
  if (
    input.name.length === 0 ||
    input.name.includes('/') ||
    input.name.includes('\\')
  ) {
    throw new HyperFailure(
      'invalid-request',
      'The executable name is not valid.'
    )
  }
  return windows
    ? findWindowsExecutable(input, host)
    : findUnixExecutable(input, host)
}

export const findExecutable = (input: {
  name: string
  explicitPath?: string
  /**
   * Folders under the user's home, relative to it, where the vendor's own
   * installer puts its program. Searched after PATH and the known folders,
   * so the program the user's terminal runs still wins.
   */
  homeFolders?: readonly string[]
}): string =>
  findExecutableIn(input, {
    os: hostOperatingSystem(),
    get path() {
      return processEnvironment()['PATH']
    },
    home: homedir(),
    isFile,
    isExecutable: isExecutableFile
  })

const execFileText = promisify(execFile)

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
]

// `ps` runs with `TZ=UTC` and the C locale, so it prints a start time
// (`lstart`) as padded UTC wall-clock text, to the second, such as
// `Mon Dec  5 06:26:00 2026`. That text is read here as UTC epoch
// milliseconds, never through this process's zone, so the same process reads
// the same value whatever zone either side holds. Whole seconds in, whole
// milliseconds out; anything not exactly that shape is null.
const parseStart = (value: string): number | null => {
  const text = value.trim().replace(/\s+/gu, ' ')
  const match =
    /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/u.exec(
      text
    )
  if (match === null) return null
  const [, weekday, month, ...fields] = match
  const [day, hour, minute, second, year] = fields.map(Number)
  const monthIndex = month === undefined ? -1 : months.indexOf(month)
  if (
    monthIndex < 0 ||
    weekday === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined ||
    year === undefined ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null
  }
  const at = Date.UTC(year, monthIndex, day, hour, minute, second)
  const date = new Date(at)
  // `Date.UTC` rolls an impossible day over; a rolled date, or a weekday that
  // does not fall on it, is not a start time `ps` printed.
  return date.getUTCDate() === day && weekdays[date.getUTCDay()] === weekday
    ? at
    : null
}

type PsRead = { ok: true; stdout: string } | { ok: false; detail: string }

const runPs = async (args: readonly string[]): Promise<PsRead> => {
  const [error, output] = await tryit(() =>
    execFileText('/bin/ps', [...args], {
      encoding: 'utf8',
      maxBuffer: Infinity, // Omitting this would use Node's smaller default.
      // The C locale keeps `lstart` in the English form `parseStart` reads,
      // and UTC keeps it independent of any zone either process holds.
      env: { ...processEnvironmentCopy(), LC_ALL: 'C', TZ: 'UTC' }
    })
  )()
  if (error !== undefined || output === undefined) {
    const detail =
      error instanceof Error && error.message.length > 0
        ? error.message
        : 'ps failed'
    return { ok: false, detail }
  }
  return { ok: true, stdout: output.stdout }
}

/**
 * A process's start: with its pid, how Hyper recognizes that process later,
 * across restarts of either. Recorded flat beside the pid, in this host's
 * shape:
 *
 *   macOS   `{ startedAt }` — UTC epoch milliseconds, from `ps` `lstart`.
 *   Linux   `{ bootId, startTicks }` — this boot's id and the raw start
 *           ticks from `/proc/<pid>/stat`, never converted, so no clock
 *           reading enters it.
 *   Windows `{ created }` — the creation time as a FILETIME decimal
 *           string, floored to whole microseconds (CIM's precision), kept
 *           a string so no number rounds it.
 */
export type ProcessStart =
  | MacosProcessStart
  | LinuxProcessStart
  | WindowsProcessStart

// Each names the other shape's keys as absent, as `startSchemas` parses them,
// so no value has both shapes' fields.
type MacosProcessStart = z.infer<typeof startSchemas.macos>

type LinuxProcessStart = z.infer<typeof startSchemas.linux>

type WindowsProcessStart = z.infer<typeof startSchemas.windows>

const wholeNumberSchema = z.number().int().nonnegative()

/**
 * A persisted record's start fields, one set per host shape, as
 * `processOwnerSchema` spreads them. Each set names the other shape's keys
 * as absent, so a body that carries both shapes' fields matches neither
 * branch.
 */
const processStartFields = {
  macos: {
    startedAt: instantSchema,
    bootId: z.undefined().optional(),
    startTicks: z.undefined().optional(),
    created: z.undefined().optional()
  },
  linux: {
    startedAt: z.undefined().optional(),
    bootId: z.string().regex(bootIdPattern),
    startTicks: wholeNumberSchema,
    created: z.undefined().optional()
  },
  windows: {
    startedAt: z.undefined().optional(),
    bootId: z.undefined().optional(),
    startTicks: z.undefined().optional(),
    created: z.string().regex(/^\d+$/u)
  }
} as const

const ownerPidSchema = z.number().int().positive()

type OwnerShape<
  Before extends z.ZodRawShape,
  Start extends z.ZodRawShape,
  Extra extends z.ZodRawShape
> = Before & { pid: typeof ownerPidSchema } & Start & Extra

/**
 * What `processOwnerSchema` returns: one object schema per host shape, each
 * `before`, the pid, that host's start fields, then `extra`. Spelled out so
 * the published declarations name these shapes instead of inlining zod's
 * internal mapped types.
 */
export type ProcessOwnerSchema<
  Before extends z.ZodRawShape,
  Extra extends z.ZodRawShape
> = z.ZodUnion<
  readonly [
    z.ZodObject<
      OwnerShape<Before, typeof processStartFields.macos, Extra>,
      z.core.$strip
    >,
    z.ZodObject<
      OwnerShape<Before, typeof processStartFields.linux, Extra>,
      z.core.$strip
    >,
    z.ZodObject<
      OwnerShape<Before, typeof processStartFields.windows, Extra>,
      z.core.$strip
    >
  ]
>

// Each host shape's record: `before`, the pid, its start flat after it,
// then `extra`, in that order.
const ownerSchema = <Before extends z.ZodRawShape, Extra extends z.ZodRawShape>(
  before: Before,
  extra: Extra
): ProcessOwnerSchema<Before, Extra> =>
  z.union([
    z.object({
      ...before,
      pid: ownerPidSchema,
      ...processStartFields.macos,
      ...extra
    }),
    z.object({
      ...before,
      pid: ownerPidSchema,
      ...processStartFields.linux,
      ...extra
    }),
    z.object({
      ...before,
      pid: ownerPidSchema,
      ...processStartFields.windows,
      ...extra
    })
  ]) as ProcessOwnerSchema<Before, Extra>

/**
 * A persisted record of a process's owner, one object per host shape: its
 * pid, its start flat after the pid, then `extra`. `before` holds any fields
 * the record writes ahead of its pid. A parse returns fields in this order,
 * so a record read and written again keeps its bytes.
 */
export function processOwnerSchema<Extra extends z.ZodRawShape>(
  extra: Extra
): ProcessOwnerSchema<Record<never, never>, Extra>
export function processOwnerSchema<
  Extra extends z.ZodRawShape,
  Before extends z.ZodRawShape
>(extra: Extra, options: { before: Before }): ProcessOwnerSchema<Before, Extra>
export function processOwnerSchema(
  extra: z.ZodRawShape,
  options?: { before: z.ZodRawShape }
) {
  return ownerSchema(options?.before ?? {}, extra)
}

const startSchemas = {
  macos: z.object(processStartFields.macos),
  linux: z.object(processStartFields.linux),
  windows: z.object(processStartFields.windows)
} as const

/** The host whose shape `start` is in, or null when it is neither's. */
export const processStartHost = (
  start: ProcessStart
): HostOperatingSystem | null => {
  if (startSchemas.macos.safeParse(start).success) return 'macos'
  if (startSchemas.linux.safeParse(start).success) return 'linux'
  if (startSchemas.windows.safeParse(start).success) return 'windows'
  return null
}

// A start, tagged with the one shape it is in. The shapes name each other's
// keys as absent, so the key that is present decides, and `start` narrows
// with the tag.
type StartShape =
  | { shape: 'macos'; start: MacosProcessStart }
  | { shape: 'linux'; start: LinuxProcessStart }
  | { shape: 'windows'; start: WindowsProcessStart }

const startShape = (start: ProcessStart): StartShape => {
  if (start.bootId !== undefined) return { shape: 'linux', start }
  if (start.created !== undefined) return { shape: 'windows', start }
  return { shape: 'macos', start }
}

/**
 * A start's fields alone, with no key for the other shape: what a record or a
 * diagnostic writes, and plain JSON. Still a `ProcessStart`.
 */
export type ProcessStartFields =
  | { startedAt: number }
  | { bootId: string; startTicks: number }
  | { created: string }

/**
 * Only the start fields of `value`, in the order they are written, for a
 * record or a diagnostic that carries a start beside other fields.
 */
export const processStartOf = (value: ProcessStart): ProcessStartFields => {
  const tagged = startShape(value)
  switch (tagged.shape) {
    case 'macos':
      return { startedAt: tagged.start.startedAt }
    case 'linux':
      return {
        bootId: tagged.start.bootId,
        startTicks: tagged.start.startTicks
      }
    case 'windows':
      return { created: tagged.start.created }
    default:
      return unreachable(tagged)
  }
}

/**
 * `pid`'s start, as `ProcessStart` records it. `unreadable` means the read
 * failed or could not be parsed. It does not mean the process is gone: only
 * `identifyProcess` decides that, and only from evidence.
 */
export type ProcessStartRead<Start extends ProcessStart = ProcessStart> =
  | { status: 'running'; start: Start }
  // `detail` says why, for a failure cause only: the ps error, or
  // `unparsed`; on Linux, which `/proc` read failed.
  | { status: 'unreadable'; detail?: string }

/**
 * The shape this host writes a process start in, named as `processStartHost`
 * names it, without reading any process. Null on an OS Hyper does not run
 * on. Never throws.
 */
export const hostProcessStartShape = (): HostOperatingSystem | null =>
  currentOperatingSystem()

const readMacosStart = async (
  pid: number
): Promise<ProcessStartRead<MacosProcessStart>> => {
  const read = await runPs(['-p', String(pid), '-o', 'lstart='])
  if (!read.ok) return { status: 'unreadable', detail: read.detail }
  const startedAt = parseStart(read.stdout)
  if (startedAt === null) return { status: 'unreadable', detail: 'unparsed' }
  return { status: 'running', start: { startedAt } }
}

// `detail` names the read that failed and its errno, such as
// `boot id unreadable: EACCES`.
const readLinuxStart = async (pid: number): Promise<ProcessStartRead> => {
  const bootId = await linuxProcesses.readBootId()
  if (!bootId.ok) return { status: 'unreadable', detail: bootId.detail }
  const startTicks = await linuxProcesses.readStartTicks(pid)
  if (!startTicks.ok) {
    return { status: 'unreadable', detail: startTicks.detail }
  }
  return {
    status: 'running',
    start: { bootId: bootId.value, startTicks: startTicks.value }
  }
}

export const readProcessStart = async (
  pid: number
): Promise<ProcessStartRead> => {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unreadable' }
  const host = currentOperatingSystem()
  switch (host) {
    case null:
      return { status: 'unreadable', detail: 'platform not supported' }
    case 'linux':
      return readLinuxStart(pid)
    case 'macos':
      return readMacosStart(pid)
    case 'windows':
      return readWindowsStart(pid)
    default:
      return unreachable(host)
  }
}

/** A pid's presence, as `processPresence` reads it. */
export type ProcessPresence = 'present' | 'absent' | 'unknown'

/** Whether a pid can be signalled. `absent` is ESRCH. Anything else that
 * is not a live process is `unknown`, never "not running". */
export const processPresence = (pid: number): ProcessPresence => {
  try {
    process.kill(pid, 0)
    return 'present'
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return 'absent'
    if (isErrno(error, 'EPERM')) return 'present'
    return 'unknown'
  }
}

/**
 * Whether `pid` is still the process that started at the recorded start.
 * `alive` — the start read now matches the recorded one.
 * `dead` — the pid is gone, or it is another process: a different start
 * or, on Linux, a different boot.
 * `unknown` — the pid may still be that process: the record is not in this
 * host's shape, or a read failed. Callers must not kill on `unknown`, and
 * must not treat it as dead.
 */
export type ProcessIdentity = 'alive' | 'dead' | 'unknown'

/** The reads `identifyProcessWith` decides from, by this host's OS. */
export type ProcessHost =
  | {
      os: 'macos'
      presence: (pid: number) => ProcessPresence
      startedAt: (pid: number) => Promise<number | null>
    }
  | {
      os: 'linux'
      presence: (pid: number) => ProcessPresence
      bootId: () => Promise<string | null>
      /** `pid`'s start ticks and state letter, or null when unread. */
      status: (
        pid: number
      ) => Promise<Pick<ProcStatus, 'startTicks' | 'state'> | null>
    }
  | {
      os: 'windows'
      presence: (pid: number) => ProcessPresence
      /** `pid`'s creation time, or null when unread. */
      created: (pid: number) => Promise<string | null>
    }

// What a pid's presence alone decides, or null when it is there.
const identityByPresence = (
  presence: ProcessPresence
): ProcessIdentity | null => {
  if (presence === 'absent') return 'dead'
  if (presence === 'unknown') return 'unknown'
  return null
}

/**
 * `identifyProcess` against the given reads. Each step that answers `dead`
 * licenses a reclaim or a kill, so the order is the contract:
 *
 *   1. the record is not in this host's shape      → unknown
 *   2. the pid is absent                           → dead
 *   3. (Linux) this boot's id is unreadable        → unknown
 *   4. (Linux) the recorded boot id differs        → dead
 *   5. the start is unreadable                     → unknown
 *   6. the start differs → dead; equal             → alive, except
 *      (Linux) a zombie (`Z`, `X`) with equal ticks → dead
 *
 * A record of the other shape says nothing about any process on this host,
 * so it is never dead, even when its pid is absent here.
 */
export const identifyProcessWith = async (
  owner: { pid: number } & ProcessStart,
  host: ProcessHost
): Promise<ProcessIdentity> => {
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return 'unknown'
  switch (host.os) {
    case 'macos': {
      const recorded = startSchemas.macos.safeParse(owner)
      if (!recorded.success) return 'unknown'
      const byPresence = identityByPresence(host.presence(owner.pid))
      if (byPresence !== null) return byPresence
      const startedAt = await host.startedAt(owner.pid)
      if (startedAt === null) return 'unknown'
      return startedAt === recorded.data.startedAt ? 'alive' : 'dead'
    }
    case 'linux': {
      const recorded = startSchemas.linux.safeParse(owner)
      if (!recorded.success) return 'unknown'
      const byPresence = identityByPresence(host.presence(owner.pid))
      if (byPresence !== null) return byPresence
      const bootId = await host.bootId()
      if (bootId === null) return 'unknown'
      if (bootId !== recorded.data.bootId) return 'dead'
      const status = await host.status(owner.pid)
      if (status === null) return 'unknown'
      if (status.startTicks !== recorded.data.startTicks) return 'dead'
      return isStoppedState(status.state) ? 'dead' : 'alive'
    }
    case 'windows': {
      const recorded = startSchemas.windows.safeParse(owner)
      if (!recorded.success) return 'unknown'
      const byPresence = identityByPresence(host.presence(owner.pid))
      if (byPresence !== null) return byPresence
      const created = await host.created(owner.pid)
      if (created === null) return 'unknown'
      return created === recorded.data.created ? 'alive' : 'dead'
    }
    default:
      return unreachable(host)
  }
}

// This host's reads, or null on an OS Hyper does not run on.
const thisProcessHost = (): ProcessHost | null => {
  const host = currentOperatingSystem()
  switch (host) {
    case null:
      return null
    case 'macos':
      return {
        os: host,
        presence: processPresence,
        startedAt: async pid => {
          const read = await readMacosStart(pid)
          return read.status === 'running' ? read.start.startedAt : null
        }
      }
    case 'linux':
      return {
        os: host,
        presence: processPresence,
        bootId: linuxProcesses.bootId,
        status: async pid => {
          const read = await linuxProcesses.readStatus(pid)
          return read.ok ? read.value : null
        }
      }
    case 'windows':
      return {
        os: host,
        presence: processPresence,
        created: async pid => {
          const read = await readWindowsStart(pid)
          return read.status === 'running' ? read.start.created : null
        }
      }
    default:
      return unreachable(host)
  }
}

export const identifyProcess = async (
  owner: { pid: number } & ProcessStart
): Promise<ProcessIdentity> => {
  const host = thisProcessHost()
  return host === null ? 'unknown' : identifyProcessWith(owner, host)
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    if (isErrno(error, 'EPERM')) return true
    throw new HyperFailure('other', 'The process could not be checked.', {
      cause: error
    })
  }
}

// Not exported: only this module can build an `OwnedPid`.
const ownedPidBrand: unique symbol = Symbol('OwnedPid')

/**
 * A pid this process spawned and still holds, as `startAttached` (with
 * `recordStart`) and `startProcess` return it. A recorded or parsed pid
 * cannot become one.
 */
export type OwnedPid = { readonly pid: number; readonly [ownedPidBrand]: true }

const ownPid = (pid: number): OwnedPid => ({ pid, [ownedPidBrand]: true })

/**
 * Sends `signal` to the process group led by `pid`, falling back to `pid`
 * alone when there is no such group. A process that is already gone is not a
 * failure; anything else throws.
 * Only for a process you started and still hold; for a recorded pid, call
 * `identifyProcess` first and `stopProcess` only when it returns `alive`, as
 * reconcile does.
 */
export const signalProcessGroup = (
  owned: OwnedPid,
  signal: NodeJS.Signals
): void => {
  signalGroup(owned.pid, signal)
}

const signalGroup = (pid: number, signal: NodeJS.Signals): void => {
  if (currentOperatingSystem() === 'windows') {
    // Started, not waited for; the wait that always follows shows a survivor.
    // The pid is one Hyper started and holds, so the listing's creation time
    // for it is its own.
    void endWindowsTreeOf(windowsStopTarget(pid, null)).catch(() => undefined)
    return
  }
  try {
    process.kill(-pid, signal)
    return
  } catch (error) {
    if (
      !isErrno(error, 'ESRCH') &&
      !isErrno(error, 'EINVAL') &&
      !isErrno(error, 'EPERM')
    ) {
      throw new HyperFailure('other', 'The process could not be stopped.', {
        cause: error
      })
    }
  }
  try {
    process.kill(pid, signal)
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return
    throw new HyperFailure('other', 'The process could not be stopped.', {
      cause: error
    })
  }
}

/**
 * Whether the process group or tree `pid` leads has a member left. On Windows
 * it reads one listing without blocking; a listing that cannot be read says
 * "running", never "gone".
 */
export const groupRunning = (pid: number): Promise<boolean> =>
  currentOperatingSystem() === 'windows'
    ? windowsTargetRunning(windowsStopTarget(pid, null))
    : Promise.resolve(isGroupRunning(pid))

// Unix only: `groupRunning` is the one to call from shared code.
const isGroupRunning = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    if (isErrno(error, 'EPERM')) return true
    if (isErrno(error, 'EINVAL')) return isRunning(pid)
    throw new HyperFailure('other', 'The process could not be checked.', {
      cause: error
    })
  }
}

/**
 * What a stop waits on, by the host it runs on: a pid and, on Linux, its
 * start ticks as read (or confirmed) before SIGTERM, null when they could not
 * be read, and the boot they were recorded in, null when they were read now
 * (in this boot). macOS has no start ticks to check. On Windows, the
 * creation time recorded, null to take it from the listing the stop reads.
 */
type StopTarget =
  | { os: 'macos'; pid: number }
  | WindowsStopTarget
  | {
      os: 'linux'
      pid: number
      startTicks: number | null
      bootId: string | null
    }

type LinuxStopTarget = Extract<StopTarget, { os: 'linux' }>

// The Linux target for a recorded start: its ticks and boot, or none when
// the start is not in the Linux shape.
const linuxStopTargetOf = (
  pid: number,
  start: ProcessStart
): LinuxStopTarget => {
  const tagged = startShape(start)
  return tagged.shape === 'linux'
    ? {
        os: 'linux',
        pid,
        startTicks: tagged.start.startTicks,
        bootId: tagged.start.bootId
      }
    : { os: 'linux', pid, startTicks: null, bootId: null }
}

// The creation time in a recorded start, or null when it is not a Windows one.
const recordedWindowsCreated = (start: ProcessStart): string | null => {
  const tagged = startShape(start)
  return tagged.shape === 'windows' ? tagged.start.created : null
}

// The target a stop checks against, from a start the caller recorded for
// this pid. On macOS no start ticks, whatever the start, and no read.
const stopTicksOf = (
  os: HostOperatingSystem,
  pid: number,
  start: ProcessStart
): StopTarget => {
  switch (os) {
    case 'macos':
      return { os, pid }
    case 'linux':
      return linuxStopTargetOf(pid, start)
    case 'windows':
      return windowsStopTarget(
        pid,
        start === null ? null : recordedWindowsCreated(start)
      )
    default:
      return unreachable(os)
  }
}

// The target with its start ticks read now, before SIGTERM. On macOS no
// read; on Linux null when unread.
const readStopTicks = async (
  os: HostOperatingSystem,
  pid: number
): Promise<StopTarget> => {
  switch (os) {
    case 'macos':
      return { os, pid }
    case 'linux':
      return {
        os,
        pid,
        startTicks: await linuxProcesses.startTicks(pid),
        bootId: null
      }
    case 'windows':
      return { os, pid, created: null }
    default:
      return unreachable(os)
  }
}

// Whether a Linux target given its recorded start is still that process,
// read right before SIGTERM. A start recorded in another boot is not, even
// with equal start ticks: ticks count from boot, and every process of that
// boot is gone. Nor is a pid whose stat is gone, or held by a process with
// other start ticks: the process asked to stop has already stopped, and
// nothing is sent. A boot id or stat that cannot be read decides nothing, so
// the stop goes on, as does a target with no ticks to check. The boot id and
// the stat are read together.
const linuxStopTargetStillOwned = async (
  target: LinuxStopTarget
): Promise<boolean> => {
  if (target.startTicks === null) return true
  const [bootId, read] = await Promise.all([
    target.bootId === null ? null : linuxProcesses.bootId(),
    linuxProcesses.readStatus(target.pid)
  ])
  if (bootId !== null && bootId !== target.bootId) return false
  if (!read.ok) return !read.vanished
  return read.value.startTicks === target.startTicks
}

// A group that `kill(-pgid, 0)` still reaches. A leader whose start ticks
// differ from the target's is a new process that took the pid: Linux never
// hands out a pid that is still a live pgid, so the target's group is gone,
// and the stranger's group is never waited on nor sent SIGKILL. A group can
// also be all zombies (exited, not yet reaped), which SIGKILL cannot remove:
// when the leader is not plainly alive, the group's members are looked up
// in `/proc` by stat field 5, and a group whose every member is a zombie has
// stopped. Anything that cannot be read whole is still running, and so is a
// walk that has not answered within `waitMs` (null: wait for it). The walk
// is awaited, and while it is out the group can be reaped and its pgid taken
// by a new leader: the leader is read again once it answers, and a leader
// with other start ticks than the target's (or, with none recorded, than
// the leader read before the walk) means the walk may have listed that new
// group, and the target's group is gone.
const linuxGroupRunning = async (
  target: LinuxStopTarget,
  waitMs: number | null
): Promise<boolean> => {
  const leader = await linuxProcesses.readStatus(target.pid)
  if (leader.ok) {
    if (
      target.startTicks !== null &&
      leader.value.startTicks !== target.startTicks
    )
      return false
    if (!isStoppedState(leader.value.state)) return true
  }
  const ticks =
    target.startTicks ?? (leader.ok ? leader.value.startTicks : null)
  const group = await linuxProcesses.groupMembers(
    target.pid,
    waitMs === null ? {} : { waitMs }
  )
  if (ticks !== null) {
    const after = await linuxProcesses.readStatus(target.pid)
    if (after.ok && after.value.startTicks !== ticks) return false
  }
  if (!group.complete || group.members.length === 0) return true
  return group.members.some(member => !isStoppedState(member.state))
}

// A Linux pid outside its own process group, signalled by pid. It has
// stopped when it is gone, a zombie, or no longer the process whose start
// ticks were read before SIGTERM: a pid another process now holds is never
// waited on, nor sent SIGKILL. A stat that vanished after `kill(pid, 0)`
// reached the pid is a process that exited and was reaped between the two
// reads: stopped. Any other stat that cannot be read decides nothing.
const linuxPidRunning = async (target: LinuxStopTarget): Promise<boolean> => {
  if (!isRunning(target.pid)) return false
  const read = await linuxProcesses.readStatus(target.pid)
  if (!read.ok) return !read.vanished
  if (isStoppedState(read.value.state)) return false
  return (
    target.startTicks === null || read.value.startTicks === target.startTicks
  )
}

// Linux commands without their own process group are signalled by pid, and
// checked by pid. On macOS a pid outside its own group reads as stopped once
// its group is gone, on purpose: macOS has no `/proc` to tell a zombie or a
// reused pid from the process asked to stop. `waitMs` caps a Linux group
// walk (null: wait for it); see `linuxGroupRunning`.
const stopTargetRunning = async (
  target: StopTarget,
  waitMs: number | null
): Promise<boolean> => {
  switch (target.os) {
    case 'macos':
      return isGroupRunning(target.pid)
    case 'linux':
      return isGroupRunning(target.pid)
        ? linuxGroupRunning(target, waitMs)
        : linuxPidRunning(target)
    case 'windows':
      return windowsTargetRunning(target)
    default:
      return unreachable(target)
  }
}

// Each check in the wait is capped by the time left before its deadline, so
// a slow `/proc` walk never stretches the grace; a walk that has not
// answered is still running. The last check waits for its walk (within the
// reader's own deadline): it decides, and a walk that has not answered says
// nothing, so it never turns a group that has stopped into a survivor. It
// runs right before any SIGKILL that follows, so a Linux pid-only target is
// re-identified by its start ticks just before it.
const waitUntilStopped = (
  target: StopTarget,
  timeoutMs: number
): Promise<boolean> =>
  waitUntilNotRunning(waitMs => stopTargetRunning(target, waitMs), timeoutMs)

// `waitUntilStopped` for any check: `running` is given the time left before
// the deadline, or null for the last check.
const waitUntilNotRunning = async (
  running: (waitMs: number | null) => Promise<boolean>,
  timeoutMs: number
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await running(deadline - Date.now()))) return true
    await delay(processStopPollMs)
  }
  return !(await running(null))
}

// Sends `signal` to the process group `pgid` and never to a bare pid. A
// group that is already gone is not a failure; anything else throws.
const signalGroupOnly = (pgid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pgid, signal)
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return
    throw new HyperFailure('other', 'The process could not be stopped.', {
      cause: error
    })
  }
}

// Whether `kill(-pgid, 0)` reaches a group, with no fallback to the bare
// pid. EPERM is a group that exists.
const groupReachable = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    if (isErrno(error, 'EPERM')) return true
    throw new HyperFailure('other', 'The process could not be checked.', {
      cause: error
    })
  }
}

// The group a reaped leader left behind, as `linuxGroupRunning` checks a
// group, with no leader to compare. The leader was reaped, so a process that
// holds its pid now is a new one: the pid was free, so the old group had no
// member left when it was handed out, and that group is gone. The leader is
// read again once the walk answers, as `linuxGroupRunning` does, so a walk
// that may have listed a new group never keeps the stop going.
const linuxReapedGroupRunning = async (
  pgid: number,
  waitMs: number | null
): Promise<boolean> => {
  if (!groupReachable(pgid)) return false
  const before = await linuxProcesses.readStatus(pgid)
  if (before.ok) return false
  const group = await linuxProcesses.groupMembers(
    pgid,
    waitMs === null ? {} : { waitMs }
  )
  const after = await linuxProcesses.readStatus(pgid)
  if (after.ok) return false
  if (!group.complete || group.members.length === 0) return true
  return group.members.some(member => !isStoppedState(member.state))
}

// A held child whose exit Node has seen is reaped, but its group can outlive
// it: processes it started that did not exit with it. Linux never hands out
// a pid that is still a live pgid, so while the child's pid has no stat,
// any group with that number is the child's, and it is stopped by group
// alone: SIGTERM, the grace, then SIGKILL, never the bare pid. A stat that
// is there is a new process that took the pid once the child's group was
// gone, and a stat that cannot be read cannot say which: nothing is sent.
const stopReapedLeaderGroup = async (pgid: number): Promise<void> => {
  const leader = await linuxProcesses.readStatus(pgid)
  if (leader.ok || !leader.vanished) return
  await stopProcessWith(
    { pid: pgid },
    {
      signal: signalGroupOnly,
      wait: (_pid, timeoutMs) =>
        waitUntilNotRunning(
          waitMs => linuxReapedGroupRunning(pgid, waitMs),
          timeoutMs
        ),
      force: group => signalGroupOnly(group, 'SIGKILL')
    }
  )
}

// Last resort when the group could not be signalled or checked. A process
// already gone is fine; any other failure to kill it is thrown.
const forceKill = (pid: number): void => {
  // `taskkill /F` is already the force, and a second try by pid alone could
  // end a stranger that took the pid since.
  if (currentOperatingSystem() === 'windows') return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if (isErrno(error, 'ESRCH')) return
      throw new HyperFailure('other', 'The process could not be stopped.', {
        cause: error
      })
    }
  }
}

// Ends the tree a Windows target leads and waits until none of it is left.
const stopWindowsTree = async (target: WindowsStopTarget): Promise<void> => {
  const ended = await endWindowsTreeOf(target)
  if (ended === null) return
  if (!(await waitUntilStopped(ended, processStopWaitMs))) {
    throw new ProcessSurvived(target.pid)
  }
}

// Ask the group to stop, wait, then force it. When the group cannot be
// signalled or checked, force it anyway and report why.
const stopProcessGroup = async (
  pid: number,
  graceMs: number,
  start: ProcessStart | null
): Promise<void> => {
  requirePid(pid)
  const os = hostOperatingSystem()
  // Windows has no SIGTERM to wait on: the tree is ended at once.
  if (os === 'windows')
    return stopWindowsTree(
      windowsStopTarget(
        pid,
        start === null ? null : recordedWindowsCreated(start)
      )
    )
  const target = await readStopTicks(os, pid)
  const [error] = await tryit(async () => {
    signalGroup(pid, 'SIGTERM')
    const exited = await waitUntilStopped(target, graceMs)
    if (exited) return
    signalGroup(pid, 'SIGKILL')
    const killed = await waitUntilStopped(target, 1_000)
    if (!killed)
      throw new HyperFailure('other', 'The process group is still running.')
  })()
  if (error === undefined) return
  forceKill(pid)
  throw error
}

/**
 * A stop that sent SIGKILL and still found the process group running. A
 * caller that must not run two processes at once refuses to go on.
 */
export class ProcessSurvived extends HyperFailure {
  readonly pid: number

  constructor(pid: number) {
    super('other', `The process group ${pid} is still running after SIGKILL.`)
    this.pid = pid
  }
}

export const stopProcessWith = async (
  input: { pid: number },
  operations: {
    signal: (pid: number, signal: NodeJS.Signals) => void
    wait: (pid: number, timeoutMs: number) => Promise<boolean>
    force: (pid: number) => void
  }
): Promise<void> => {
  if (!Number.isInteger(input.pid) || input.pid <= 0) {
    throw new HyperFailure('invalid-request', 'The process id is not valid.')
  }
  const [error, stopped] = await tryit(async () => {
    // Windows has no SIGTERM: the one signal there ends the tree at once, so
    // there is no grace to wait through.
    if (currentOperatingSystem() === 'windows') {
      operations.signal(input.pid, 'SIGKILL')
      return operations.wait(input.pid, processStopWaitMs)
    }
    operations.signal(input.pid, 'SIGTERM')
    const exited = await operations.wait(input.pid, processStopWaitMs)
    if (exited) return true
    operations.signal(input.pid, 'SIGKILL')
    return operations.wait(input.pid, 1_000)
  })()
  if (error !== undefined) {
    operations.force(input.pid)
    throw error
  }
  // SIGKILL was sent and the group is still there: say so, so a caller
  // never starts a replacement beside a process that did not exit.
  if (!stopped) throw new ProcessSurvived(input.pid)
}

/**
 * Stop `pid`'s process group, or on Linux `pid` alone when it leads none:
 * SIGTERM, a grace, then SIGKILL to what is still running. On Linux a zombie
 * counts as stopped, and a pid-only target whose start ticks changed since
 * before SIGTERM is never sent SIGKILL. `start` is the pid's recorded start.
 * On Linux its start ticks are read again before SIGTERM, and a pid that is
 * gone or now held by a process with other start ticks is sent nothing: the
 * process asked to stop already has. On macOS nothing is read; with a
 * `start` given SIGTERM is sent before this awaits anything, and with
 * `start` null the start-ticks read (`readStopTicks`, which on macOS reads
 * nothing) is still awaited before SIGTERM. `start` is null when the caller
 * holds only the pid: on Linux its start ticks are then read before SIGTERM. `exited`, for a child this
 * process spawned and still holds, is its exit as `startAttached` or
 * `startProcess` returns it: on Linux, once Node has seen that exit the
 * child is reaped and its pid may be anyone's, so the pid itself is never
 * signalled. The group it led can outlive it: while the pid has no stat,
 * that group is the child's and is stopped by group alone; once a process
 * holds the pid again, nothing is sent.
 */
export const stopProcess = async (input: {
  pid: number
  start: ProcessStart | null
  exited?: Promise<ProcessExit>
}): Promise<void> => {
  assertSupportedPlatform()
  const os = hostOperatingSystem()
  // Watched from the call, so an exit Node has already seen reads as ended
  // by the time any read below answers.
  const held =
    os === 'linux' && input.exited !== undefined
      ? watchExit(input.exited)
      : null
  const target =
    input.start === null
      ? await readStopTicks(os, input.pid)
      : stopTicksOf(os, input.pid, input.start)
  // A start given on Linux is confirmed before SIGTERM; one read just now,
  // with no start given, needs no second read. macOS reads nothing, and
  // awaits nothing here.
  const owned =
    input.start !== null && target.os === 'linux'
      ? await linuxStopTargetStillOwned(target)
      : true
  // Windows: the creation time recorded, or the listing's, decides what is
  // ours; there is no group to signal and no SIGTERM.
  if (target.os === 'windows') return stopWindowsTree(target)
  // Checked last, with no await before SIGTERM: Node reaps a child in the
  // callback that reports its exit, so a child not yet seen to exit still
  // holds its pid when SIGTERM is sent.
  if (held?.ended() === true) return stopReapedLeaderGroup(input.pid)
  if (!owned) return
  await stopProcessWith(
    { pid: input.pid },
    {
      signal: signalGroup,
      wait: (_pid, timeoutMs) => waitUntilStopped(target, timeoutMs),
      force: forceKill
    }
  )
}

export type ProcessExit = {
  status: number | null
  signal: NodeJS.Signals | null
}

/** A started process, its start (as `readProcessStart` reads it) flat. */
export type StartedProcess = {
  pid: number
  /** `pid` as a handle `signalProcessGroup` accepts. */
  owned: OwnedPid
  /** The caller must read it: a full pipe stalls the child. */
  stderr: Readable
  exited: Promise<ProcessExit>
} & ProcessStart

export type StartProcessInput = {
  argv: readonly string[]
  env?: Readonly<Record<string, string>>
}

// The one copy of `process.env` as a plain object; Windows names are
// upper-cased, as one name has many spellings there, and a consumer-supplied
// object merged over the copy wins only for a name spelled the same way.
export const processEnvironmentCopy = (): Record<string, string> =>
  windowsEnvironmentKeys(process.env)

/**
 * `env` without undefined values, its names upper-cased on Windows, where
 * they ignore case, and unchanged elsewhere. If two spellings meet, the later
 * one in `Object.entries` order wins.
 */
export const windowsEnvironmentKeys = (
  env: Record<string, string | undefined>
): Record<string, string> => {
  const copy: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined)
      copy[process.platform === 'win32' ? key.toUpperCase() : key] = value
  }
  return copy
}

// The environment vendor processes start from. The login shell's dead
// session values are dropped before the merge, so they can't replace Hyper's
// own live ones; the merged result is dropped again, so a dead value of
// Hyper's own that the shell didn't replace is dropped too.
export const processEnvironment = (): Record<string, string> => {
  const env = processEnvironmentCopy()
  if (!loginShellEnvironment.isOn()) return dropDeadSessionEnvironment(env)
  const reported = loginShellEnvironment.environment()
  const shell = reported === null ? null : dropDeadSessionEnvironment(reported)
  // Merge before provider cleaning; adding shell values later restores keys
  // such as ANTHROPIC_API_KEY that the provider deliberately removed.
  const folders = unique([
    ...(shell?.['PATH']?.split(delimiter) ?? []),
    ...(env['PATH']?.split(delimiter) ?? []),
    ...knownFolders({ os: hostOperatingSystem(), home: homedir() })
  ])
  return dropDeadSessionEnvironment({
    ...env,
    ...shell,
    PATH: folders.join(delimiter)
  })
}

// A start time is how this process is recognized after a restart. A listing
// that cannot be read is not evidence the process ended.
const startTimeReadDelaysMs = [0, 90, 90] as const

const watchExit = (exited: Promise<ProcessExit>): { ended: () => boolean } => {
  const exit = { ended: false }
  void exited.then(
    () => {
      exit.ended = true
    },
    () => {
      exit.ended = true
    }
  )
  return { ended: () => exit.ended }
}

const processEnded = async (
  pid: number,
  exit: { ended: () => boolean }
): Promise<boolean> => {
  if (exit.ended()) return true
  return processPresence(pid) === 'absent'
}

const endedBeforeStart = (): never => {
  throw new HyperFailure(
    'other',
    'The process ended before its start time could be recorded.'
  )
}

const abandonStartTime = async (
  pid: number,
  exited: Promise<ProcessExit>,
  exit: { ended: () => boolean },
  readDetail: string
): Promise<never> => {
  if (await processEnded(pid, exit)) endedBeforeStart()
  const [stopError] = await tryit(() =>
    stopProcess({ pid, start: null, exited })
  )()
  // describeFailure renders text and Error causes.
  const stopText =
    stopError === undefined
      ? 'stopped'
      : stopError instanceof Error
        ? stopError.message
        : 'failed'
  throw new HyperFailure(
    'other',
    'The process started, but its start time could not be read.',
    {
      cause: `readDetail: ${readDetail}; stopError: ${stopText}`
    }
  )
}

const recordStartTime = (
  pid: number,
  exited: Promise<ProcessExit>
): Promise<ProcessStart> => {
  const exit = watchExit(exited)
  const readAt = (
    delays: readonly number[],
    lastDetail: string
  ): Promise<ProcessStart> => {
    const [wait, ...rest] = delays
    if (wait === undefined)
      return abandonStartTime(pid, exited, exit, lastDetail)
    const read = async (): Promise<ProcessStart> => {
      const observed = await readProcessStart(pid)
      if (observed.status === 'running') return observed.start
      if (await processEnded(pid, exit)) endedBeforeStart()
      return readAt(rest, observed.detail ?? 'unreadable')
    }
    if (wait === 0) return read()
    return delay(wait).then(read)
  }
  return readAt(startTimeReadDelaysMs, 'never read')
}

export const startProcess = async (
  input: StartProcessInput
): Promise<StartedProcess> => {
  assertSupportedPlatform()
  const executable = input.argv[0]
  if (executable === undefined || input.argv.length === 0) {
    throw new HyperFailure(
      'invalid-request',
      'The process arguments are empty.'
    )
  }
  // Its own process group, outliving this process; only stderr is kept.
  const child = spawn(executable, input.argv.slice(1), {
    env: input.env ?? processEnvironment(),
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe']
  })
  const exited = new Promise<ProcessExit>(resolveExit => {
    child.once('exit', (status, signal) => {
      resolveExit({ status, signal })
    })
    child.once('error', () => {
      resolveExit({ status: null, signal: null })
    })
  })
  if (child.pid === undefined || child.stderr === null) {
    throw new HyperFailure('other', 'The process did not start.')
  }
  const pid = child.pid
  child.unref()
  const stderr = child.stderr
  const start = await recordStartTime(pid, exited)
  return { pid, owned: ownPid(pid), ...start, stderr, exited }
}

export const createTokenFile = async (
  filePath: string
): Promise<{ filePath: string; token: string }> => {
  assertSupportedPlatform()
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('base64url')
  await writeFile(filePath, token, { encoding: 'utf8', mode: 0o600 })
  await chmod(filePath, 0o600)
  return { filePath, token }
}

/** A stable private folder whose name is taken by something not ours alone. */
export class PrivateFolderRefused extends HyperFailure {
  constructor(path: string, why: string) {
    super('other', 'The private folder is not safe to use.', {
      cause: `${path}: ${why}`
    })
  }
}

/** Refuses a folder that is not a real directory of this user's, mode 0700. */
const requireOwnPrivateFolder = async (
  path: string,
  uid: number
): Promise<void> => {
  const info = await lstat(path)
  if (info.isSymbolicLink())
    throw new PrivateFolderRefused(path, 'it is a symbolic link')
  if (!info.isDirectory())
    throw new PrivateFolderRefused(path, 'it is not a folder')
  if (info.uid !== uid)
    throw new PrivateFolderRefused(path, `it is owned by user ${info.uid}`)
  const mode = info.mode & 0o777
  if (mode !== 0o700)
    throw new PrivateFolderRefused(path, `its mode is ${mode.toString(8)}`)
}

// A new, empty folder in the temp area for one short-lived use, such as a
// sign-in probe, under a random name that starts with `prefix`. Only this
// user can read it: on the platforms Hyper supports, mkdtemp creates the
// folder with Unix mode 0700 (a umask can only remove bits) and those mode
// bits are the guarantee. `remove` deletes it and everything in it, and never
// rejects: a folder that is already gone counts as removed, and one that
// cannot be removed is returned with its cause rather than thrown, so it does
// not change the outcome of the work that used it.
export type PrivateFolder = {
  path: string
  remove: () => Promise<{ removed: true } | { removed: false; cause: Error }>
}

export const PrivateFolder = {
  create: async (prefix: string): Promise<PrivateFolder> => {
    assertSupportedPlatform()
    const path = await mkdtemp(join(tmpdir(), prefix))
    const remove: PrivateFolder['remove'] = async () => {
      const [cause] = await tryit(() =>
        rm(path, { recursive: true, force: true })
      )()
      return cause === undefined ? { removed: true } : { removed: false, cause }
    }
    return { path, remove }
  },
  // The same folder on every call, for a use that needs one fixed place,
  // such as a vendor's probe that files state by folder. It lives under
  // `private-folders` in Hyper's per-user state folder, never the shared temp
  // area, where another local user could take the name first and deny it
  // for good. The `private-folders` folder and the folder at `name` are each
  // made with Unix mode 0700 when missing and never removed. Each is used
  // only when it is a real directory, owned by this user, with mode exactly
  // 0700: anything else is refused rather than repaired, so nothing runs in
  // a folder someone else controls.
  stable: async (name: string): Promise<string> => {
    assertSupportedPlatform()
    const uid = process.getuid?.()
    if (uid === undefined) {
      throw new HyperFailure('other', 'Not supported on this platform yet.')
    }
    const parent = join(userStateDirectory(), 'private-folders')
    const [madeParent] = await tryit(() =>
      mkdir(parent, { recursive: true, mode: 0o700 })
    )()
    if (madeParent !== undefined && !isErrno(madeParent, 'EEXIST'))
      throw madeParent
    await requireOwnPrivateFolder(parent, uid)
    const path = join(parent, name)
    const [made] = await tryit(() => mkdir(path, { mode: 0o700 }))()
    if (made !== undefined && !isErrno(made, 'EEXIST')) throw made
    await requireOwnPrivateFolder(path, uid)
    return path
  }
}

export const requireDirectory = (path: string): string => {
  assertSupportedPlatform()
  if (!isAbsolute(path)) {
    throw new HyperFailure(
      'invalid-request',
      'The home folder must be an absolute path.'
    )
  }
  const [statError, stat] = tryit(() => statSync(path))()
  if (statError !== undefined || stat === undefined || !stat.isDirectory()) {
    throw new HyperFailure('invalid-request', 'The home folder does not exist.')
  }
  return path
}

export type RunningProcess = {
  pid: number
  stdin: Writable
  stdout: Readable
  stderr: Readable
  exited: Promise<ProcessExit>
}

/**
 * A `RunningProcess` whose start was recorded: when it started, and the pid
 * as one this process owns. What `startAttached` with `recordStart` returns.
 */
export type RecordedProcess = RunningProcess &
  ProcessStart & {
    owned: OwnedPid
  }

type StartAttachedInput = {
  argv: readonly string[]
  env?: Readonly<Record<string, string>>
  cwd?: string
  // Whether the child leads its own process group. Default true. False keeps
  // it in Hyper's group, so a terminal's Ctrl-C reaches it as it reaches Hyper.
  detached?: boolean
}

export function startAttached(
  input: StartAttachedInput & { recordStart: true }
): Promise<RecordedProcess>
export function startAttached(
  input: StartAttachedInput
): Promise<RunningProcess>
export function startAttached(
  input: StartAttachedInput & { recordStart?: true }
): Promise<RunningProcess | RecordedProcess> {
  assertSupportedPlatform()
  const executable = input.argv[0]
  if (executable === undefined || input.argv.length === 0) {
    return Promise.reject(
      new HyperFailure('invalid-request', 'The process arguments are empty.')
    )
  }
  const env = input.env ?? processEnvironment()
  const child = spawn(executable, input.argv.slice(1), {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env,
    detached: input.detached ?? true,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const exited = new Promise<ProcessExit>(resolveExit => {
    child.once('exit', (status, signal) => {
      resolveExit({ status, signal })
    })
  })
  return new Promise((resolveStarted, rejectStarted) => {
    const fail = (error: unknown): void => {
      rejectStarted(
        new HyperFailure('other', 'The process did not start.', {
          cause: error
        })
      )
    }
    child.once('error', fail)
    child.once('spawn', () => {
      child.off('error', fail)
      const pid = child.pid
      const stdin = child.stdin
      const stdout = child.stdout
      const stderr = child.stderr
      if (
        pid === undefined ||
        stdin === null ||
        stdout === null ||
        stderr === null
      ) {
        fail(undefined)
        return
      }
      const running = { pid, stdin, stdout, stderr, exited }
      if (input.recordStart !== true) {
        resolveStarted(running)
        return
      }
      void recordStartTime(pid, exited).then(
        start => {
          resolveStarted({ ...running, ...start, owned: ownPid(pid) })
        },
        error => {
          rejectStarted(error)
        }
      )
    })
  })
}

export type CommandOutput = {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
}

// stopProcess already forces the group when it cannot stop it cleanly.
const stopChild = async (running: RunningProcess): Promise<void> => {
  await tryit(() =>
    stopProcess({ pid: running.pid, start: null, exited: running.exited })
  )()
}

// Read through a call. AbortSignal.aborted changes while we wait, and a
// direct check is narrowed to false for the rest of the function.
const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true

const collectStream = (
  stream: Readable
): { text: () => string; done: Promise<void> } => {
  const pieces: Buffer[] = []
  const done = new Promise<void>(resolveDone => {
    stream.on('data', (chunk: Buffer | string) => {
      pieces.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    stream.once('end', resolveDone)
    stream.once('error', () => resolveDone())
  })
  return {
    text: () => {
      const length = pieces.reduce((sum, piece) => sum + piece.byteLength, 0)
      try {
        return Buffer.concat(pieces, length).toString('utf8')
      } catch (cause) {
        throw new HyperFailure(
          'other',
          `The runtime could not read ${length} bytes of command output.`,
          { cause }
        )
      }
    },
    done
  }
}

export const runCommand = async (input: {
  argv: readonly string[]
  env?: Readonly<Record<string, string>>
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<CommandOutput> => {
  if (
    input.timeoutMs !== undefined &&
    (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0)
  ) {
    throw new HyperFailure('invalid-request', 'The deadline is not valid.')
  }
  // Already aborted: do not spawn. A later abort kills the whole group.
  if (isAborted(input.signal)) {
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const running = await startAttached({
    argv: input.argv,
    ...(input.env === undefined ? {} : { env: input.env })
  })
  if (isAborted(input.signal)) {
    await stopChild(running)
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const stdout = collectStream(running.stdout)
  const stderr = collectStream(running.stderr)
  const signal = input.signal
  const waits: {
    timedOut: boolean
    timer: NodeJS.Timeout | undefined
    onAbort: (() => void) | undefined
  } = { timedOut: false, timer: undefined, onAbort: undefined }
  const cancelled = new Promise<void>(resolveCancel => {
    if (signal === undefined) return
    const onAbort = (): void => {
      resolveCancel()
    }
    waits.onAbort = onAbort
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  const timeout = new Promise<void>(resolveTimeout => {
    if (input.timeoutMs === undefined) return
    waits.timer = setTimeout(() => {
      waits.timedOut = true
      resolveTimeout()
    }, input.timeoutMs)
  })
  const outcome = await Promise.race([
    running.exited.then(() => 'exited' as const),
    timeout.then(() => 'timed-out' as const),
    cancelled.then(() => 'cancelled' as const)
  ])
  if (waits.timer !== undefined) clearTimeout(waits.timer)
  if (signal !== undefined && waits.onAbort !== undefined) {
    signal.removeEventListener('abort', waits.onAbort)
  }
  const aborted = outcome === 'cancelled' || isAborted(signal)
  if (aborted || outcome === 'timed-out') await stopChild(running)
  await running.exited
  await Promise.all([stdout.done, stderr.done])
  if (aborted) {
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const exited = await running.exited
  return {
    status: exited.status,
    signal: exited.signal,
    stdout: stdout.text(),
    stderr: stderr.text(),
    timedOut: waits.timedOut
  }
}

const lsofPath = '/usr/sbin/lsof'
const listenerLookupMs = 5_000

/**
 * The one process listening on a TCP port, by pid and start. macOS asks
 * lsof; Linux reads the kernel's socket tables and fd links in `/proc`.
 * `none` — the listing succeeded and no listener is visible to us on the
 * port. lsof without root cannot see other users' sockets, and `/proc` sees
 * only this network namespace's, so `none` never means "free to use":
 * callers must treat it as a failure to verify, as the Grok provider's
 * serve.ts does. (On Linux another user's listener, listed but not
 * attributable, reads `unreadable`.)
 * `unreadable` — the listing failed, timed out, could not be parsed, named
 * more than one process, found a listening socket it could not attribute to
 * a process, or the process's start time could not be read. `reason` says
 * which, for a failure cause only; it is not a contract to branch on.
 * Unknown is not ours: callers must treat `unreadable` as not verified,
 * never as `none`.
 */
export type ListeningProcess =
  | ({ status: 'found'; pid: number } & ProcessStart)
  | 'none'
  | ListenerUnreadable

type ListenerUnreadable = Extract<
  LinuxListenerFinding,
  { status: 'unreadable' }
>

const listenerUnreadable = (reason: string): ListenerUnreadable => ({
  status: 'unreadable',
  reason
})

// The listener `pid` with its start, or unreadable carrying why the start
// could not be read.
const listenerWithStart = async (pid: number): Promise<ListeningProcess> => {
  const read = await readProcessStart(pid)
  if (read.status !== 'running') {
    return listenerUnreadable(
      `start unreadable: ${read.detail ?? 'unreadable'}`
    )
  }
  return { status: 'found', pid, ...read.start }
}

// `lsof -F p` prints a `p<pid>` line per process and an `f<fd>` line per
// open socket. Any other line is output this does not understand.
const listenerPids = (stdout: string): ReadonlySet<number> | null => {
  const pids = new Set<number>()
  for (const line of stdout.split('\n')) {
    if (line.length === 0 || /^f\S+$/u.test(line)) continue
    const match = /^p([1-9]\d*)$/u.exec(line)
    if (match === null || match[1] === undefined) return null
    pids.add(Number(match[1]))
  }
  return pids
}

// Linux reads listeners from `/proc`. One lookup per Hyper process, made on
// first use. A lookup gets the same deadline as lsof on macOS.
const linuxListeners: { current: LinuxListenerLookup | null } = {
  current: null
}

const linuxListeningProcess = async (
  port: number
): Promise<ListeningProcess> => {
  linuxListeners.current ??= createLinuxListenerLookup({ procRoot: '/proc' })
  const lookup = linuxListeners.current
  const controller = new AbortController()
  const find = async (): Promise<ListeningProcess> => {
    const found = await lookup.find(port, controller.signal)
    if (found === 'none' || found.status === 'unreadable') return found
    return listenerWithStart(found.pid)
  }
  const timeout = listenerUnreadable('lookup deadline expired')
  const timer: { id?: NodeJS.Timeout } = {}
  const expired = new Promise<ListeningProcess>(resolve => {
    timer.id = setTimeout(() => {
      resolve(timeout)
      controller.abort()
    }, listenerLookupMs)
  })
  try {
    return await Promise.race([find(), expired])
  } finally {
    clearTimeout(timer.id)
  }
}

// Every listener on the port counts, whatever address it is bound to: a
// second process on the same port is doubt, and doubt is `unreadable`.
// `host` is the address the caller will connect to; it must be an IP
// literal, so the question asked is about one exact place.
export const listeningProcess = async (input: {
  host: string
  port: number
}): Promise<ListeningProcess> => {
  assertSupportedPlatform()
  if (isIP(input.host) === 0) {
    return listenerUnreadable('host is not an IP address')
  }
  if (!Number.isInteger(input.port) || input.port <= 0 || input.port > 65535) {
    return listenerUnreadable('invalid port')
  }
  const host = hostOperatingSystem()
  switch (host) {
    case 'linux':
      return linuxListeningProcess(input.port)
    case 'macos':
      break
    case 'windows':
      return listenerUnreadable('not read on Windows')
    default:
      return unreachable(host)
  }
  const [error, output] = await tryit(() =>
    runCommand({
      argv: [lsofPath, '-nP', `-iTCP:${input.port}`, '-sTCP:LISTEN', '-Fp'],
      timeoutMs: listenerLookupMs
    })
  )()
  if (error !== undefined || output === undefined) {
    return listenerUnreadable(
      `lsof failed: ${error instanceof Error ? error.message : 'no output'}`
    )
  }
  if (output.timedOut) return listenerUnreadable('lookup deadline expired')
  // lsof exits 1, silently, when nothing matches. Exit 1 with anything
  // printed is a failure, not an empty port.
  if (output.status === 1) {
    return output.stdout.length === 0 && output.stderr.length === 0
      ? 'none'
      : listenerUnreadable('lsof exited 1 with output')
  }
  if (output.status !== 0) {
    return listenerUnreadable(
      `lsof exited ${output.status ?? `on ${output.signal ?? 'a signal'}`}`
    )
  }
  const pids = listenerPids(output.stdout)
  if (pids === null) return listenerUnreadable('lsof output unparsed')
  if (pids.size > 1) return listenerUnreadable('several processes own the port')
  const [pid] = [...pids]
  if (pid === undefined) return listenerUnreadable('lsof listed no process')
  return listenerWithStart(pid)
}

const shellOutputCap = 8 * 1024

const splitBounded = (text: string, cap: number): readonly string[] => {
  if (text.length === 0) return []
  if (text.length <= cap) return [text]
  return [text.slice(0, cap), ...splitBounded(text.slice(cap), cap)]
}

const unixShellArgv = (command: string): Argv => ['/bin/sh', '-c', command]

// Reads the `go` line from stdin before running `command`: anything else, or
// no line, ends the shell without running it.
const unixDeferredArgv = (command: string): Argv => [
  '/bin/sh',
  '-c',
  'IFS= read -r reply || exit 0; [ "$reply" = go ] || exit 0; exec /bin/sh -c "$1"',
  '_',
  command
]

/**
 * The argv a shell pipeline runs under: `sh -c` on macOS and Linux, a
 * PowerShell script on Windows. The command string is the shell's own text.
 */
export const shellArgv = (command: string): Argv =>
  hostValue({
    macos: unixShellArgv(command),
    linux: unixShellArgv(command),
    windows: powerShellTextArgv(command)
  })

// `shellArgv`, but waiting for `go` on stdin before the command runs.
const deferredShellArgv = (command: string): Argv =>
  hostValue({
    macos: unixDeferredArgv(command),
    linux: unixDeferredArgv(command),
    windows: powerShellDeferredArgv(command)
  })

export type ShellExit =
  | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'cancelled' }
  | { kind: 'timeout' }
  | { kind: 'spawn'; message: string }
  | { kind: 'stop-failed'; message: string }

export type ShellOutput = { stream: 'stdout' | 'stderr'; text: string }

export type ShellHandle = {
  pid?: number
  exit: Promise<ShellExit>
  onOutput: (listener: (output: ShellOutput) => void) => void
  cancel: () => void
  start?: () => void
}

export type RunShell = (input: {
  command: string
  env: Readonly<Record<string, string>>
  signal?: AbortSignal
  deferStart?: boolean
}) => ShellHandle

const stopInstallGroup = (
  pid: number,
  start: ProcessStart | null
): Promise<void> => stopProcessGroup(pid, 2_000, start)

/**
 * Runs one shell pipeline (`sh -c`, or PowerShell on Windows) with stdin closed and no TTY. The
 * caller's env is the whole environment. Output is handed to listeners in
 * bounded pieces. Cancel stops the process group. Refuses to
 * run as root. Does not call the macOS-only process stop.
 */
export const runShell: RunShell = input => {
  if (process.getuid?.() === 0) {
    throw new HyperFailure(
      'invalid-request',
      'Hyper will not run an installer as root.'
    )
  }
  if (isAborted(input.signal)) {
    throw new HyperFailure('cancelled', 'The command was cancelled.')
  }
  const [program, ...args] = input.deferStart
    ? deferredShellArgv(input.command)
    : shellArgv(input.command)
  const child = spawn(program, args, {
    env: { ...input.env },
    // On Windows a non-detached installer ends if Hyper's host exits
    // mid-install (R2): a fact, not something worked around here.
    // Its own process group, for the group stop. Not on Windows: there it
    // means no console, and PowerShell then drops its output; the tree stop
    // needs no group.
    detached: currentOperatingSystem() !== 'windows',
    shell: false,
    windowsHide: true,
    stdio: [input.deferStart ? 'pipe' : 'ignore', 'pipe', 'pipe']
  })
  child.stdin?.on('error', () => undefined)
  // On Windows the shell's creation time is read now, so a stop after the
  // shell exits can still tell the installer it left running from a stranger
  // that took the shell's pid.
  const shellStart =
    child.pid !== undefined && currentOperatingSystem() === 'windows'
      ? readWindowsStart(child.pid)
      : null
  const listeners: Array<(output: ShellOutput) => void> = []
  const pending: {
    reason: ShellExit | null
    stdout: boolean
    stderr: boolean
    stopping: boolean
  } = { reason: null, stdout: false, stderr: false, stopping: false }
  const settled: { done: boolean } = { done: false }
  const box: { resolve: (exit: ShellExit) => void } = {
    resolve: () => undefined
  }
  const exit = new Promise<ShellExit>(resolve => {
    box.resolve = value => {
      if (settled.done) return
      settled.done = true
      resolve(value)
    }
  })
  const finish = (reason: ShellExit): void => {
    if (pending.reason === null) pending.reason = reason
    if (!pending.stdout || !pending.stderr || pending.stopping) return
    box.resolve(pending.reason)
  }
  const mark = (stream: 'stdout' | 'stderr'): void => {
    if (stream === 'stdout') pending.stdout = true
    else pending.stderr = true
    if (pending.reason !== null) finish(pending.reason)
  }
  const emit = (stream: 'stdout' | 'stderr', chunk: Buffer | string): void => {
    const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    for (const text of splitBounded(piece, shellOutputCap)) {
      const output = { stream, text }
      for (const listener of listeners) listener(output)
    }
  }
  const stdout = child.stdout
  const stderr = child.stderr
  if (stdout === null || stderr === null) {
    pending.stdout = true
    pending.stderr = true
  } else {
    stdout.on('data', (chunk: Buffer | string) => {
      emit('stdout', chunk)
    })
    stderr.on('data', (chunk: Buffer | string) => {
      emit('stderr', chunk)
    })
    stdout.on('error', () => undefined)
    stderr.on('error', () => undefined)
    stdout.once('end', () => {
      mark('stdout')
    })
    stderr.once('end', () => {
      mark('stderr')
    })
  }
  const stop = (reason: ShellExit): void => {
    if (pending.stopping || settled.done) return
    pending.stopping = true
    pending.reason = reason
    const pid = child.pid
    void (async () => {
      if (pid !== undefined) {
        const read = shellStart === null ? null : await shellStart
        await stopInstallGroup(
          pid,
          read?.status === 'running' ? read.start : null
        )
      }
      if (!pending.stdout || !pending.stderr)
        await new Promise<void>(resolve => setTimeout(resolve, 1_000))
    })()
      .catch(error => {
        pending.reason = {
          kind: 'stop-failed',
          message:
            error instanceof Error
              ? error.message
              : 'The installer could not be stopped.'
        }
      })
      .finally(() => {
        stdout?.destroy()
        stderr?.destroy()
        pending.stdout = true
        pending.stderr = true
        pending.stopping = false
        finish(pending.reason ?? reason)
      })
  }
  child.once('error', error => {
    pending.stdout = true
    pending.stderr = true
    finish({
      kind: 'spawn',
      message:
        error instanceof Error ? error.message : 'The installer did not start.'
    })
  })
  child.once('exit', (code, signal) => {
    const reason: ShellExit = { kind: 'exit', code, signal }
    const pid = child.pid
    // Until the check settles `pending.reason` is unset, so the streams
    // ending cannot resolve the run early; a cancel in that time wins, as
    // `stop` and `finish` both leave an earlier reason alone.
    void (async () => {
      const [groupError, running] = await tryit(
        async () => pid !== undefined && (await groupRunning(pid))
      )()
      if (groupError !== undefined) {
        stop({
          kind: 'stop-failed',
          message: 'The installer process group could not be checked.'
        })
        return
      }
      if (running) {
        stop(reason)
        return
      }
      finish(reason)
      if (pending.stdout && pending.stderr) return
      setTimeout(() => {
        stdout?.destroy()
        stderr?.destroy()
        pending.stdout = true
        pending.stderr = true
        if (pending.reason !== null) finish(pending.reason)
      }, 1_500).unref()
    })()
  })
  const onAbort = (): void => {
    stop({ kind: 'cancelled' })
  }
  input.signal?.addEventListener('abort', onAbort, { once: true })
  void exit.then(() => {
    input.signal?.removeEventListener('abort', onAbort)
  })
  return {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    exit,
    onOutput(listener) {
      listeners.push(listener)
    },
    cancel() {
      stop({ kind: 'cancelled' })
    },
    ...(input.deferStart
      ? {
          start: () => {
            if (pending.reason !== null || child.stdin?.writable !== true)
              return
            child.stdin.end('go\n')
          }
        }
      : {})
  }
}
