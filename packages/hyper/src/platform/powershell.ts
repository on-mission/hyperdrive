import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tryit } from 'radash'

// The argv that runs a PowerShell script byte for byte.

/** A program and its arguments, the program always there. */
export type Argv = readonly [string, ...string[]]

// Progress records would reach stderr as CLIXML when it is a pipe.
const encoded = (script: string): string =>
  Buffer.from(
    `$ProgressPreference = 'SilentlyContinue'; ${script}`,
    'utf16le'
  ).toString('base64')

/**
 * The argv that runs `script` in Windows PowerShell exactly as written. The
 * script travels base64-encoded as UTF-16, so no quoting layer between Hyper
 * and PowerShell can change it. Spawn it with `windowsHide: true` and
 * `shell: false`.
 */
export const powerShellArgv = (script: string): Argv => [
  'powershell.exe',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-EncodedCommand',
  encoded(script)
]

/**
 * `powerShellArgv` for a command whose output a person reads, such as an
 * installer: every stream reaches stdout or stderr as plain text.
 * -EncodedCommand writes the other streams to stderr as CLIXML, so the same
 * encoded script is decoded inside -Command instead. Warnings arrive on
 * stdout as `WARNING:` lines.
 *
 * The exit code is -EncodedCommand's: an `exit N` or a throw ends the script
 * as before, and otherwise the script's own last statement decides (0 when
 * it succeeded, 1 when not). The closing line says so, because -Command
 * would read the outer script block's status instead.
 */
export const powerShellTextArgv = (script: string): Argv => [
  'powershell.exe',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-Command',
  `& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded(`${script}\nif ($?) { exit 0 } else { exit 1 }`)}'))))`
]

/**
 * `powerShellTextArgv`, but reading the `go` line from stdin first: anything
 * else, or no line, ends the script without running `command`.
 */
export const powerShellDeferredArgv = (command: string): Argv =>
  powerShellTextArgv(
    `$l = [Console]::In.ReadLine(); if ($l -ne 'go') { exit 0 }\n${command}`
  )

const execFileText = promisify(execFile)

export type PowerShellRead =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; detail: string }

// Runs `script` in PowerShell and returns what it printed. A failure's detail
// is PowerShell's exit code and stderr, or why it did not start.
export const runPowerShell = async (
  script: string
): Promise<PowerShellRead> => {
  const [program, ...args] = powerShellArgv(script)
  const [error, output] = await tryit(() =>
    execFileText(program, args, {
      encoding: 'utf8',
      maxBuffer: Infinity, // Omitting this would use Node's smaller default.
      windowsHide: true,
      shell: false
    })
  )()
  if (error !== undefined || output === undefined) {
    const code =
      error instanceof Error && 'code' in error ? String(error.code) : 'none'
    const stderr =
      error instanceof Error && 'stderr' in error ? String(error.stderr) : ''
    const message = error instanceof Error ? error.message : 'powershell failed'
    return {
      ok: false,
      detail: `powershell exit ${code}: ${stderr.trim() || message}`
    }
  }
  return { ok: true, stdout: output.stdout, stderr: output.stderr }
}

// Why output PowerShell printed is not what was asked for: what it printed
// and what it said on stderr, exit code 0.
export const unreadableOutput = (read: {
  stdout: string
  stderr: string
}): string =>
  `powershell exit 0, output "${read.stdout.trim()}", stderr "${read.stderr.trim()}"`
