import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { HyperFailure } from '../failure.js'

export const installPlatformSchema = z.enum(['macos', 'linux', 'windows'])

export type InstallPlatform = z.infer<typeof installPlatformSchema>

/** An operating system Hyper runs on, in the install vocabulary. */
export type HostOperatingSystem = Extract<
  InstallPlatform,
  'macos' | 'linux' | 'windows'
>

// Every OS Hyper runs on, by Node's name for it. An OS with no entry here is
// not supported, whatever it is.
const hostOperatingSystems: {
  readonly [platform in NodeJS.Platform]?: HostOperatingSystem
} = {
  darwin: 'macos',
  linux: 'linux',
  win32: 'windows'
}

/**
 * This host's OS, or null on an OS Hyper does not run on. Never throws. For
 * the other files in `platform/` only; the only reader of the table above.
 */
export const currentOperatingSystem = (): HostOperatingSystem | null =>
  hostOperatingSystems[process.platform] ?? null

/** Whether Hyper runs on this OS: macOS, Linux or Windows. Never throws. */
export const isSupportedPlatform = (): boolean =>
  currentOperatingSystem() !== null

export const assertSupportedPlatform = (): void => {
  hostOperatingSystem()
}

/** The OS this Hyper runs on. Refuses any OS Hyper does not support. */
export const hostOperatingSystem = (): HostOperatingSystem => {
  const entry = currentOperatingSystem()
  if (entry !== null) return entry
  throw new HyperFailure('other', 'Not supported on this platform yet.', {
    host: { platform: process.platform, arch: process.arch }
  })
}

/**
 * This host's entry from a per-OS table that names every OS Hyper runs on.
 * A caller names what differs by OS; only this module picks the entry.
 */
export const hostValue = <T>(values: Record<HostOperatingSystem, T>): T =>
  values[hostOperatingSystem()]

/** Fails with a plain refusal for a part of Hyper not built for Windows yet. */
export const notYetOnWindows = (what: string): never => {
  throw new HyperFailure('other', `Not supported on Windows yet: ${what}.`)
}

/** The OS and CPU this Hyper runs on, as Node names them. */
export const hostPlatformTag = (): {
  platform: NodeJS.Platform
  arch: NodeJS.Architecture
} => ({ platform: process.platform, arch: process.arch })

/**
 * The install method for an OS, `os` defaulting to this host. Only that OS's
 * own entry is considered, never another's. An unsupported host is offered
 * nothing; this never throws. No provider is named here.
 */
export const installMethodFor = <Method>(
  methods: {
    macos?: Method | undefined
    linux?: Method | undefined
    windows?: Method | undefined
  },
  os?: HostOperatingSystem
): { platform: HostOperatingSystem; method: Method } | null => {
  const host = os ?? currentOperatingSystem()
  if (host === null) return null
  const method = methods[host]
  if (method === undefined) return null
  return { platform: host, method }
}

export const hostTargetSchema = z.discriminatedUnion('os', [
  z.object({
    os: z.literal('linux'),
    arch: z.enum(['x64', 'arm64']),
    libc: z.enum(['glibc', 'musl'])
  }),
  z.object({ os: z.literal('macos'), arch: z.enum(['x64', 'arm64']) }),
  z.object({ os: z.literal('windows'), arch: z.enum(['x64', 'arm64']) })
])

/** An OS, CPU and (on Linux) libc a vendor ships a harness for. */
export type HostTarget = z.infer<typeof hostTargetSchema>

/** All eight hosts, for a provider whose vendor ships everywhere. */
export const everyHost: readonly HostTarget[] = [
  { os: 'macos', arch: 'x64' },
  { os: 'macos', arch: 'arm64' },
  { os: 'linux', arch: 'x64', libc: 'glibc' },
  { os: 'linux', arch: 'x64', libc: 'musl' },
  { os: 'linux', arch: 'arm64', libc: 'glibc' },
  { os: 'linux', arch: 'arm64', libc: 'musl' },
  { os: 'windows', arch: 'x64' },
  { os: 'windows', arch: 'arm64' }
]

const reportSchema = z.object({
  header: z.object({ glibcVersionRuntime: z.string().optional() })
})

let linuxLibc: 'glibc' | 'musl' | undefined

// Node itself says which libc it runs on: glibc builds report the runtime
// version, musl builds report none.
const hostLibc = (): 'glibc' | 'musl' => {
  if (linuxLibc === undefined) {
    const report = reportSchema.safeParse(process.report.getReport())
    linuxLibc =
      report.success && report.data.header.glibcVersionRuntime !== undefined
        ? 'glibc'
        : 'musl'
  }
  return linuxLibc
}

/**
 * This Hyper process's host, or null outside the HostTarget vocabulary. The
 * process, not the CPU: x64 Node under emulation on arm64 is x64. Never
 * throws.
 */
export const currentHost = (): HostTarget | null => {
  const arch = z.enum(['x64', 'arm64']).safeParse(process.arch)
  if (!arch.success) return null
  switch (process.platform) {
    case 'darwin':
      return { os: 'macos', arch: arch.data }
    case 'win32':
      return { os: 'windows', arch: arch.data }
    case 'linux':
      return { os: 'linux', arch: arch.data, libc: hostLibc() }
    default:
      return null
  }
}

/** Whether `host` is one of `hosts`. */
export const hostIn = (
  hosts: readonly HostTarget[],
  host: HostTarget
): boolean => hosts.some(item => sameHost(item, host))

const sameHost = (a: HostTarget, b: HostTarget): boolean =>
  a.os === b.os &&
  a.arch === b.arch &&
  (a.os !== 'linux' || (b.os === 'linux' && a.libc === b.libc))

// Which local-address scheme this process uses. Not a host claim: the gate
// stays closed; this only picks pipe names over socket paths.
const usesWindowsAddresses = (): boolean => process.platform === 'win32'

/**
 * The folder, or on Windows the pipe-name prefix, for Keeper's local sockets.
 * `namespace` names the data folder. Unix: `/tmp/hyper-keeper-<uid>-<namespace>`.
 * Windows: `\\.\pipe\hyper-keeper-<16 hex>-`, with the user in the hash
 * because pipe names are machine-wide.
 */
export const localSocketRoot = (namespace: string): string =>
  usesWindowsAddresses()
    ? `\\\\.\\pipe\\hyper-keeper-${createHash('sha256')
        .update(`${userInfo().username}\0${namespace}`)
        .digest('hex')
        .slice(0, 16)}-`
    : join('/tmp', `hyper-keeper-${process.getuid?.() ?? 0}-${namespace}`)

/** Make the socket root usable: a private folder on Unix, nothing for a pipe prefix. */
export const prepareSocketRoot = async (root: string): Promise<void> => {
  if (usesWindowsAddresses()) return
  await mkdir(root, { recursive: true, mode: 0o700 })
}

/** The address of a named listener under a socket root. */
export const localListenAddress = (root: string, name: string): string =>
  usesWindowsAddresses() ? `${root}${name}` : join(root, `${name}.sock`)

/** The file name of Keeper's executable. */
export const keeperBinaryName = (): string =>
  usesWindowsAddresses() ? 'hyper-keeper.exe' : 'hyper-keeper'

/** How Hyper starts Keeper: through WMI and a pipe, or with an inherited descriptor. */
export const keeperLaunchKind = (): 'wmi' | 'fd' =>
  usesWindowsAddresses() ? 'wmi' : 'fd'

/** Whether closing one side of a local socket leaves the other side open. */
export const localSocketsHalfClose = (): boolean => !usesWindowsAddresses()
