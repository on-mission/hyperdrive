import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

// Hyper keeps install locks under `$XDG_STATE_HOME/hyper` (else
// `~/.local/state/hyper`) on Linux. This run gets its own state folder, so
// no test writes into the home folder of whoever ran it, CI's user included.
//
// The run always gets the temporary folder, even when the shell already set
// `XDG_STATE_HOME`: that value is the user's real state folder. A test
// that checks XDG behaviour sets the variable itself.

declare module 'vitest' {
  export interface ProvidedContext {
    hyperStateHome: string
  }
}

export const setup = async (
  project: TestProject
): Promise<() => Promise<void>> => {
  const stateHome = await mkdtemp(join(tmpdir(), 'hyper-test-state-'))
  // Workers start after this and inherit it; the setup file re-applies it
  // for each test file, in case an earlier file in the same worker moved it.
  process.env['XDG_STATE_HOME'] = stateHome
  project.provide('hyperStateHome', stateHome)

  return async () => {
    await rm(stateHome, { recursive: true, force: true })
  }
}
