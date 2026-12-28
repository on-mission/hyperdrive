// Started detached with stdin a pipe from the test run or worker.
// The pipe closes even when its owner is killed.
import { spawnSync } from 'node:child_process'
import { readlinkSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const command = (name, args, env) =>
  spawnSync(name, args, { encoding: 'utf8', env, windowsHide: true })

const executableOf = pid => {
  if (process.platform === 'linux') {
    try {
      return readlinkSync(`/proc/${pid}/exe`)
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code))
        throw error
      return undefined
    }
  }
  // macOS ps comm can also come from argv[0]. lsof reads the executable
  // vnode from the kernel. The main executable is the first text entry.
  const found = command('/usr/sbin/lsof', [
    '-a',
    '-p',
    String(pid),
    '-d',
    'txt',
    '-Fn'
  ])
  if (found.error) throw found.error
  return found.stdout
    .split('\n')
    .find(line => line.startsWith('n'))
    ?.slice(1)
}

const kill = pid => {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

const reapWindows = paths => {
  const result = command(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `
      $ErrorActionPreference = 'Stop'
      $paths = @($env:HYPER_REAPER_BINARY, $env:HYPER_REAPER_RETIRED)
      foreach ($candidate in Get-CimInstance Win32_Process) {
        if ($paths -notcontains $candidate.ExecutablePath) { continue }
        $processId = $candidate.ProcessId
        $current = Get-CimInstance Win32_Process -Filter "ProcessId = $processId"
        if ($paths -notcontains $current.ExecutablePath) { continue }
        & taskkill.exe /PID $processId /T /F
        if ($LASTEXITCODE -ne 0) {
          throw "taskkill failed for Keeper PID $processId (exit $LASTEXITCODE)"
        }
      }
      `
    ],
    {
      ...process.env,
      HYPER_REAPER_BINARY: paths[0],
      HYPER_REAPER_RETIRED: paths[1]
    }
  )
  if (result.status !== 0)
    throw result.error ?? Error(`Could not reap test Keepers: ${result.stderr}`)
}

const reapUnix = paths => {
  const listed = command('ps', ['-axo', 'pid=,ppid=,comm='])
  if (listed.status !== 0)
    throw listed.error ?? Error('Could not list test Keepers')
  const rows = listed.stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match === null
      ? []
      : [{ pid: Number(match[1]), ppid: Number(match[2]), comm: match[3] }]
  })
  for (const keeper of rows) {
    // Linux comm is a short name. Use it only as a candidate filter.
    if (process.platform !== 'linux' && !paths.includes(keeper.comm)) continue
    if (!paths.includes(executableOf(keeper.pid))) continue
    // Keeper starts its agent in a process group of its own.
    for (const agent of rows) if (agent.ppid === keeper.pid) kill(-agent.pid)
    kill(keeper.pid)
  }
}

const binary = process.argv[2]
let reaped = false
const once = async () => {
  if (reaped) return
  reaped = true
  const executable = realpathSync(binary)
  const retired = join(dirname(executable), `retired-${basename(executable)}`)
  renameSync(executable, retired)
  // A host that already started a spawn can finish it before we enumerate.
  await delay(200)
  const paths = [
    executable,
    retired,
    binary,
    join(dirname(binary), basename(retired))
  ]
  if (process.platform === 'win32') reapWindows(paths)
  else reapUnix(paths)
  rmSync(dirname(binary), { recursive: true, force: true })
}
const stop = () => {
  // A recursive teardown can signal the reaper itself while the owner pipe
  // is still open. Finish cleanup and exit in that case as well.
  process.stdin.destroy()
  void once().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
process.stdin.on('end', stop)
process.stdin.on('error', stop)
process.stdin.resume()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.send?.('ready', () => {
  if (process.connected) process.disconnect?.()
})
