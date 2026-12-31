import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { type Argv, powerShellArgv } from './powershell.js'

// An ID that lasts until the machine stops, however it stops. Files written
// without a sync carry it: one with another boot's ID may be half written.
//
//   Linux    the kernel's boot_id
//   macOS    kern.bootsessionuuid
//   Windows  a random ID in a volatile registry key of this user. Windows
//            keeps such a key in memory only, so no power loss can bring an
//            old one back. BootId in the registry is saved late and could
//            repeat after one.
//
// When none can be read, this process uses an ID of its own.

const key = 'Software\\HyperdriveBoot'
const idPattern = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i
const windowsRead: Argv = ['reg.exe', 'query', `HKCU\\${key}`, '/v', 'id']
// reg.exe cannot create a volatile key.
const windowsCreate = powerShellArgv(
  `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${key}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [Microsoft.Win32.RegistryOptions]::Volatile); ` +
    `if (-not $k.GetValue('id')) { $k.SetValue('id', [guid]::NewGuid().ToString()) }; [Console]::Out.Write($k.GetValue('id'))`
)

/** The commands to try in order, on a system that has no file to read. */
export const bootIdCommands = (platform: NodeJS.Platform): readonly Argv[] =>
  platform === 'darwin'
    ? [['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid']]
    : platform === 'win32'
      ? [windowsRead, windowsCreate]
      : []

const options = {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 10_000
} as const
const parse = (text: string): string | undefined =>
  idPattern.exec(text)?.[0].toLowerCase()

const linuxBootId = (): string | undefined => {
  if (process.platform !== 'linux') return undefined
  try {
    return parse(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'))
  } catch {
    return undefined
  }
}

let known: string | undefined
let reading: Promise<void> | undefined

/** Reads the ID off the event loop. Undefined once it is known. */
export const prepareBootId = (): Promise<void> | undefined => {
  known ??= linuxBootId()
  if (known !== undefined) return undefined
  reading ??= (async () => {
    for (const [program, ...args] of bootIdCommands(process.platform)) {
      try {
        const { stdout } = await promisify(execFile)(program, args, options)
        known ??= parse(stdout)
      } catch {
        // Try the next command.
      }
      if (known !== undefined) return
    }
    known ??= randomUUID()
  })()
  return reading
}

/** The ID now. Reads it here when nothing prepared it. */
export const bootId = (): string => {
  known ??= linuxBootId()
  if (known !== undefined) return known
  for (const [program, ...args] of bootIdCommands(process.platform)) {
    try {
      known = parse(
        execFileSync(program, args, {
          ...options,
          stdio: ['ignore', 'pipe', 'ignore']
        })
      )
    } catch {
      // Try the next command.
    }
    if (known !== undefined) return known
  }
  known = randomUUID()
  return known
}
