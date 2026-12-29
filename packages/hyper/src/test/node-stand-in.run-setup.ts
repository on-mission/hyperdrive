import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { TestProject } from 'vitest/node'
import { testTempRoot } from './temp-root.js'

declare module 'vitest' {
  interface ProvidedContext {
    hyperNodeStandIn: string | null
  }
}

export const setup = async (project: TestProject) => {
  if (process.platform !== 'win32') {
    project.provide('hyperNodeStandIn', null)
    return
  }

  const root = await mkdtemp(join(testTempRoot(), 'hyper-node-stand-in-'))
  const binary = join(root, 'stand-in.exe')
  const clean = () => rm(root, { recursive: true, force: true, maxRetries: 5 })
  try {
    // Windows PowerShell compiles this fixture into a native entry point
    // once per run. Hyper is still responsible for launching the vendor path.
    await promisify(execFile)(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; Add-Type -Path $env:HYPER_TEST_LAUNCHER_SOURCE -OutputAssembly $env:HYPER_TEST_LAUNCHER_BINARY -OutputType ConsoleApplication"
      ],
      {
        windowsHide: true,
        env: {
          ...process.env,
          HYPER_TEST_LAUNCHER_SOURCE: fileURLToPath(
            new URL('./node-stand-in.cs', import.meta.url)
          ),
          HYPER_TEST_LAUNCHER_BINARY: binary
        }
      }
    )
    const entry = join(root, 'pipe check.cjs')
    await writeFile(
      join(root, 'stand-in.launch'),
      `${process.execPath}\n${entry}\n`
    )
    await writeFile(
      entry,
      `const input = require('node:fs').readFileSync(0, 'utf8')
process.stdout.write(JSON.stringify({ input, args: process.argv.slice(2) }))
process.stderr.write('stand-in stderr')
process.exitCode = 23
`
    )
    const args = ['with spaces', 'literal"quote', 'trailing\\']
    const probe = spawn(binary, args, {
      detached: true,
      windowsHide: true,
      signal: AbortSignal.timeout(15_000),
      stdio: 'pipe'
    })
    const closed = once(probe, 'close')
    let stdout = ''
    let stderr = ''
    probe.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
    })
    probe.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk
    })
    probe.stdin.on('error', () => {})
    probe.stdin.end('stand-in stdin')
    const [status, signal] = await closed
    if (
      status !== 23 ||
      stdout !== JSON.stringify({ input: 'stand-in stdin', args }) ||
      stderr !== 'stand-in stderr'
    ) {
      throw new Error(
        `Windows stand-in failed its pipe check (exit ${status ?? signal}): ${stderr}\nstdout: ${stdout}`
      )
    }
    project.provide('hyperNodeStandIn', binary)
    return clean
  } catch (error) {
    await clean()
    throw error
  }
}
