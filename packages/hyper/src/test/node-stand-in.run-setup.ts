import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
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
    project.provide('hyperNodeStandIn', binary)
    return clean
  } catch (error) {
    await clean()
    throw error
  }
}
