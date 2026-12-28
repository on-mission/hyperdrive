import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createId } from '../../events/id.js'
import type { RunShell, ShellExit, ShellOutput } from '../../platform/index.js'
import { everyHost, runShell as realShell } from '../../platform/index.js'
import {
  type BeginInstallInput,
  createInstallRegistry as createRealInstallRegistry
} from '../install.js'

type ProviderStatus =
  | { status: 'not-installed' }
  | { status: 'not-signed-in' }
  | { status: 'ready'; plan: null; email: null }
type TestState = ProviderStatus

import type {
  InstallEvent,
  InstallMethod,
  InstallRun,
  InstallStart,
  ProviderSetup
} from '../setup.js'

const createInstallRegistry = (
  ...args: Parameters<typeof createRealInstallRegistry>
) => {
  const registry = createRealInstallRegistry(...args)
  return {
    ...registry,
    begin: ({
      status,
      ...input
    }: Omit<TestBeginInput, 'setup' | 'providerId'>) =>
      registry.begin({
        ...input,
        state: async () =>
          (await status()).status === 'not-installed' ? 'missing' : 'current'
      })
  }
}
const registries = new Map<string, ReturnType<typeof createInstallRegistry>>()
type TestBeginInput = Omit<BeginInstallInput, 'state'> & {
  status: () => Promise<TestState>
  runShell?: RunShell
  // null: decide as Linux.
  hostMethod?: {
    platform: 'macos' | 'linux'
    method: InstallMethod
  } | null
}

const testRegistry = (setup: ProviderSetup, providerId: string) => {
  const recipe = structuredClone(setup)
  const state = {
    registry: createInstallRegistry(recipe, providerId, {
      lockDirectory: null
    }),
    started: false
  }
  return {
    begin: (input: Omit<TestBeginInput, 'setup' | 'providerId'>) => {
      if (!state.started) {
        const platform =
          input.hostMethod === null ? 'linux' : input.hostMethod?.platform
        state.registry = createInstallRegistry(recipe, providerId, {
          lockDirectory: null,
          ...(input.runShell === undefined ? {} : { runShell: input.runShell }),
          ...(platform === undefined ? {} : { platform })
        })
        state.started = true
      }
      const { runShell, hostMethod, ...request } = input
      void runShell
      void hostMethod
      return state.registry.begin(request)
    },
    isRunning: () => state.registry.isRunning(),
    cancel: (input: { runId: string }) => state.registry.cancel(input),
    stopAll: () => state.registry.stopAll(),
    setup: () => state.registry.setup()
  }
}

const beginInstall = (input: TestBeginInput) => {
  const registry =
    registries.get(input.providerId) ??
    testRegistry(input.setup, input.providerId)
  registries.set(input.providerId, registry)
  return registry.begin(input)
}
const cancelInstall = async (input: { providerId: string; runId: string }) => {
  const registry = registries.get(input.providerId)
  if (registry === undefined) return
  if (input.runId === 'none') await registry.stopAll()
  else await registry.cancel({ runId: input.runId })
  registries.delete(input.providerId)
}

const missing: ProviderStatus = { status: 'not-installed' }

const ready: ProviderStatus = {
  status: 'ready',
  plan: null,
  email: null
}

const method: InstallMethod = {
  command: 'printf hi',
  changes: ['writes nothing'],
  rerunsUpgrade: false,
  source: 'https://example.com/install'
}

const setupFor = (input?: {
  command?: string
  notOffered?: string
  env?: Record<string, string>
}): ProviderSetup => ({
  docsUrl: 'https://example.com/docs',
  install: {
    hosts: [...everyHost],
    executable: 'tool',
    supported: '>= 1.0.0',
    methods: {
      macos: {
        ...method,
        command: input?.command ?? method.command,
        ...(input?.env === undefined ? {} : { env: input.env })
      },
      linux: {
        ...method,
        command: input?.command ?? method.command,
        ...(input?.env === undefined ? {} : { env: input.env })
      }
    },
    ...(input?.notOffered === undefined ? {} : { notOffered: input.notOffered })
  },
  signIn: {
    defaultLane: 'browser',
    lanes: [
      {
        id: 'browser',
        label: 'Browser',
        kind: 'browser',
        steps: [{ kind: 'open-link', text: 'Open it.' }],
        inputs: [],
        start: { startable: true }
      }
    ]
  }
})

const host = (setup: ProviderSetup) => {
  const chosen = setup.install.methods.macos
  if (chosen === undefined) throw new Error('the test setup has no method')
  return { platform: 'macos' as const, method: chosen }
}

type ShellControl = {
  emit: (output: ShellOutput) => void
  finish: (exit: ShellExit) => void
  command: string | null
  env: Readonly<Record<string, string>> | null
  cancels: number
}

const scripted = (): { runShell: RunShell; control: ShellControl } => {
  const control: ShellControl = {
    emit: () => undefined,
    finish: () => undefined,
    command: null,
    env: null,
    cancels: 0
  }
  const runShell: RunShell = input => {
    control.command = input.command
    control.env = input.env
    const listeners: Array<(output: ShellOutput) => void> = []
    const box: { resolve: (exit: ShellExit) => void } = {
      resolve: () => undefined
    }
    const exit = new Promise<ShellExit>(resolve => {
      box.resolve = resolve
    })
    control.emit = output => {
      for (const listener of listeners) listener(output)
    }
    control.finish = value => {
      box.resolve(value)
    }
    return {
      exit,
      onOutput: listener => {
        listeners.push(listener)
      },
      cancel: () => {
        control.cancels += 1
        box.resolve({ kind: 'cancelled' })
      }
    }
  }
  return { runShell, control }
}

const mustStart = (value: InstallStart): InstallRun => {
  if (value.outcome !== 'started') {
    throw new Error(`expected a run, got ${value.outcome}`)
  }
  return value.run
}

const eventsOf = async (run: InstallRun): Promise<InstallEvent[]> => {
  const events: InstallEvent[] = []
  for await (const event of run.events()) events.push(event)
  return events
}

test('exit 0 then found installs, and the command string is the method command', async () => {
  const providerId = `install-${createId()}`
  const shell = scripted()
  const state: { status: ProviderStatus } = { status: missing }
  const setup = setupFor()
  try {
    const run = mustStart(
      await beginInstall({
        providerId,
        setup,
        status: async () => state.status,

        explicitExecutable: false,
        hostMethod: host(setup),
        runShell: shell.runShell
      })
    )
    expect(shell.control.command).toBe(setup.install.methods.macos?.command)
    const pending = eventsOf(run)
    state.status = ready
    shell.control.emit({ stream: 'stdout', text: 'done\n' })
    shell.control.finish({ kind: 'exit', code: 0, signal: null })
    const events = await pending
    expect(events.map(event => event.type)).toEqual([
      'snapshot',
      'output',
      'checking'
    ])
    expect(await run.result).toEqual({ outcome: 'installed' })
  } finally {
    await cancelInstall({ providerId, runId: 'none' })
  }
})

test('a non-zero exit fails with the exit code and the original tail', async () => {
  const providerId = `install-${createId()}`
  const shell = scripted()
  const setup = setupFor()
  const secret = 'user@example.com sk-abcDEF_123'
  try {
    const run = mustStart(
      await beginInstall({
        providerId,
        setup,
        status: async () => missing,

        explicitExecutable: false,
        hostMethod: host(setup),
        runShell: shell.runShell
      })
    )
    const pending = eventsOf(run)
    shell.control.emit({ stream: 'stdout', text: `${secret}\n` })
    shell.control.finish({ kind: 'exit', code: 2, signal: null })
    const events = await pending
    const output = events.find(event => event.type === 'output')
    const result = await run.result
    expect(result).toMatchObject({
      outcome: 'failed',
      reason: 'exit',
      exitCode: 2
    })
    expect(output).toMatchObject({ text: `${secret}\n` })
    expect(result).toMatchObject({ tail: [secret] })
  } finally {
    await cancelInstall({ providerId, runId: 'none' })
  }
})

test('a pending installer settles when cancelled', async () => {
  const providerId = `install-${createId()}`
  const root = await mkdtemp(join(tmpdir(), 'hyper-install-timeout-'))
  const setup = setupFor({ command: 'sleep 30' })
  try {
    const run = mustStart(
      await beginInstall({
        providerId,
        setup,
        status: async () => missing,

        explicitExecutable: false,
        hostMethod: host(setup),

        runShell: realShell
      })
    )
    await run.cancel()
    expect(await run.result).toEqual({ outcome: 'cancelled' })
  } finally {
    await cancelInstall({ providerId, runId: 'none' })
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

test('long lines and an idle subscriber preserve the entire installer output', async () => {
  const setup = setupFor()
  const registry = testRegistry(setup, 'provider')
  const shell = scripted()
  const run = mustStart(
    await registry.begin({
      status: async () => missing,
      explicitExecutable: false,
      hostMethod: host(setup),
      runShell: shell.runShell
    })
  )
  const idle = run.events()
  const line = 'x'.repeat(100_000) + ' user@example.test'
  const lines = Array.from({ length: 16 }, (_, index) => `${index} ${line}`)
  for (const text of lines) {
    shell.control.emit({ stream: 'stdout', text: text.slice(0, 8_192) })
    shell.control.emit({ stream: 'stdout', text: text.slice(8_192) + '\n' })
  }
  shell.control.finish({ kind: 'exit', code: 1, signal: null })
  expect(await run.result).toMatchObject({ outcome: 'failed', tail: lines })
  const received = []
  for await (const event of idle)
    if (event.type === 'output') received.push(event.text)
  expect(received).toEqual(lines.map(text => text + '\n'))
})

// A run's result is its end: once it resolves, the run's machine lock is
// gone, and a second install of the same provider starts. Here the lock
// file's removal is slow (held until the second install has its answer,
// or 1 s). Started the instant the first result resolves, the second
// install must not be refused as "still running" by the run that ended.

// A cancel that never finishes leaves `begin` pending for good. This fails it
// at a deadline, with its own message, rather than at the test timeout.

// The registry is closed after the lock records the spawn and before the
// install starts: the getter is read at exactly that point. Nothing may run,
// `begin` must settle as cancelled, and the machine lock must be gone so the
// next Hyper process can install.
// The same window for a vendor shell, on the real deferred shell: the
// registry closes (no signal is aborted), so only the registry's own recheck
// keeps the installer from being told to go.

// `cancel` signals the group at once, and a TERM that lands kills the waiting
// shell before it reads its go. A TERM that has not landed (ignored, or not
// yet delivered) is the case only `start`'s own guard covers: it is held back
// here, so a start after cancel that writes the go runs the installer.
// A started in-process installer has no process group to wait on: its exit is
// the installer's own return. Cancel must not report that exit early, or the
// lock is freed while the installer is still writing, and a second Hyper
// process installs into the same folder at the same time.

// A `runInProcess` that throws before returning its promise has started the
// handle, so cancel alone never finishes its exit. `begin` must still settle,
// as a failure, and give the machine lock back for the next install.
// A shell handle with no pid (the spawn never produced a process) recorded no
// group, so the lock can only be freed if the cancel path says it never
// spawned. Otherwise it stays `spawning`, owned by this live process, and no
// later install of the provider can claim it.

// An in-process installer that fails says why: its error's message is the
// failed run's last output line, so the tail the user reads carries it. It
// throws before returning its promise, or returns one that rejects.
