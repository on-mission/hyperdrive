import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { HyperFailure } from '../failure.js'
import { processEnvironmentCopy } from '../platform/index.js'
import { powerShellArgv } from '../platform/powershell.js'

// The command line comes in through the environment, never through this text.
// ShowWindow 0 keeps a console window off the desktop.
const startKeeperScript = `
$ErrorActionPreference = 'Stop'
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:HYPER_KEEPER_COMMAND_LINE; ProcessStartupInformation = $startup }
[pscustomobject]@{ ReturnValue = [int]$result.ReturnValue; ProcessId = [int]$result.ProcessId } | ConvertTo-Json -Compress
`

const pidExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      error.code === 'ESRCH'
    )
  }
}

/**
 * Start Keeper through WMI, so it belongs to no job or console of ours and
 * outlives this process, and return the bootstrap pipe it connects to. There
 * is one attempt, no retry and no limit of our own: it ends when Keeper
 * connects, when WMI refuses, or when Keeper's process is gone.
 */
export const startWindowsKeeper = async (
  keeperBinary: string
): Promise<Socket> => {
  const name = `hk-boot-${randomBytes(8).toString('hex')}`
  const server = createServer()
  const connected = new Promise<Socket>(resolve => {
    server.once('connection', resolve)
  })
  server.listen(`\\\\.\\pipe\\${name}`)
  await once(server, 'listening')
  try {
    const [program, ...args] = powerShellArgv(startKeeperScript)
    const powershell = spawn(program, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...processEnvironmentCopy(),
        HYPER_KEEPER_COMMAND_LINE: `"${keeperBinary}" --bootstrap-pipe ${name}`
      }
    })
    let stdout = ''
    let stderr = ''
    powershell.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    powershell.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const finished = once(powershell, 'close').then(
      ([code]) => ({ code: typeof code === 'number' ? code : null }),
      (error: unknown) => {
        throw new HyperFailure('other', 'PowerShell did not start.', {
          cause: error
        })
      }
    )
    const first = await Promise.race([
      connected.then(socket => ({ socket })),
      finished
    ])
    if ('socket' in first) return first.socket
    const wmi = (): unknown => {
      try {
        return JSON.parse(stdout) as unknown
      } catch {
        return null
      }
    }
    const result = wmi()
    const returnValue =
      typeof result === 'object' &&
      result !== null &&
      'ReturnValue' in result &&
      typeof result.ReturnValue === 'number'
        ? result.ReturnValue
        : null
    const pid =
      typeof result === 'object' &&
      result !== null &&
      'ProcessId' in result &&
      typeof result.ProcessId === 'number'
        ? result.ProcessId
        : null
    if (first.code !== 0 || returnValue !== 0 || pid === null) {
      throw new HyperFailure(
        'other',
        `Windows could not start Keeper (WMI return value ${returnValue ?? 'unknown'}).`,
        {
          raw: {
            exitCode: first.code,
            returnValue,
            stdout,
            stderr
          }
        }
      )
    }
    // Waiting for what really happens: Keeper connects, or its process ends.
    const gone = (async () => {
      while (pidExists(pid)) await delay(100)
      throw new HyperFailure('other', 'Keeper exited before it connected.', {
        raw: { processId: pid }
      })
    })()
    void gone.catch(() => undefined)
    return await Promise.race([connected, gone])
  } finally {
    server.close()
  }
}
