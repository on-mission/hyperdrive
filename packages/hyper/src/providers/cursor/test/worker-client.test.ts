import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import { testTempRoot } from '../../../test/temp-root.js'
import { createCursorWorker } from '../worker-client.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

const children = vi.hoisted(() => ({
  nextSpawn: null as ChildProcess | null
}))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const spawn = (...args: Parameters<typeof actual.spawn>): ChildProcess => {
    const child = children.nextSpawn ?? actual.spawn(...args)
    children.nextSpawn = null
    return child
  }
  return { ...actual, spawn }
})

// Run a real child with controlled code while retaining the worker's usual
// stdio, exit events and default executable for the replacement.
const nextWorker = async (source: string): Promise<ChildProcess> => {
  const { spawn } =
    await vi.importActual<typeof import('node:child_process')>(
      'node:child_process'
    )
  const child = spawn(process.execPath, ['-e', source], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  children.nextSpawn = child
  return child
}

describe('Cursor worker child failures', () => {
  it('an old worker that outlives stop() does not end the call that replaced it', async () => {
    const root = await mkdtemp(join(testTempRoot(), 'cursor-worker-outlived-'))
    const worker = createCursorWorker(root, process.execPath)
    let old: ChildProcess | undefined
    let closed: Promise<unknown> | undefined
    try {
      await writeSdkStandIn(root)
      old = await nextWorker('setInterval(() => {}, 1000)')
      closed = once(old, 'close')
      // Simulate the child surviving stop's termination request on every OS.
      const kill = old.kill.bind(old)
      vi.spyOn(old, 'kill').mockImplementation(signal =>
        signal === 'SIGKILL' ? kill(signal) : true
      )
      const first = worker.call('status')
      const outcome = first.catch((error: unknown) => error)
      await worker.stop()
      // stop() gave up on it: still alive, and no longer the worker's.
      expect(old.exitCode).toBeNull()
      expect(old.signalCode).toBeNull()
      expect(worker.isRunning).toBe(false)

      const replacement = worker.call('status')
      const exited = once(old, 'exit')
      // The old child's exit lands while the replacement's call is pending.
      old.kill('SIGKILL')
      await exited
      expect(worker.isRunning).toBe(true)
      expect(worker.generation).toBe(2)
      expect(await replacement).toMatchObject({ status: 'logged-out' })
      // The old child's own call still ends with it.
      expect(await outcome).toMatchObject({ kind: 'cancelled' })
    } finally {
      old?.kill('SIGKILL')
      await closed
      await worker.stop()
      await rm(root, { recursive: true, force: true })
    }
  }, 10_000)

  // A failed spawn emits `error` and never `exit`. stop() that waits only for
  // `exit` sits out its kill timer on a child that was never there.
})

// Every string, number and boolean a cause holds, however it is shaped: a
// string, an Error (own properties, `cause` and `code` included) or a record.
// Stacks are left out when measuring the tail's size, and kept when looking
// for a secret.
const causeParts = (
  value: unknown,
  stacks: boolean,
  seen: Set<object> = new Set()
): string[] => {
  if (typeof value === 'string') return [value]
  if (typeof value === 'number' || typeof value === 'boolean')
    return [String(value)]
  if (typeof value !== 'object' || value === null || seen.has(value)) return []
  seen.add(value)
  const children = Array.isArray(value)
    ? value
    : Object.getOwnPropertyNames(value)
        .filter(name => stacks || name !== 'stack')
        .map(name => (value as Record<string, unknown>)[name])
  return children.flatMap(child => causeParts(child, stacks, seen))
}

const causeText = (error: unknown, stacks = true): string =>
  causeParts(error instanceof Error ? error.cause : undefined, stacks).join(
    '\n'
  )

// A failed spawn or exit reports the native process evidence verbatim.
describe('a Cursor worker failure says why the worker ended', () => {
  it('a non-zero exit carries the exit code and complete stderr', async () => {
    const root = await mkdtemp(join(testTempRoot(), 'cursor-worker-why-exit-'))
    const worker = createCursorWorker(root, process.execPath)
    try {
      await writeSdkStandIn(root)
      const stderr = 'loading the SDK\nTypeError: worker-stderr-marker\n'
      await nextWorker(`
        require('node:readline').createInterface({ input: process.stdin }).once(
          'line', () => process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(77))
        )
      `)
      const thrown = await worker
        .call('status')
        .catch((error: unknown) => error)
      expect(thrown).toBeInstanceOf(HyperFailure)
      expect(thrown).toMatchObject({
        kind: 'provider-unavailable',
        provider: 'cursor',
        message: expect.stringContaining('TypeError: worker-stderr-marker'),
        raw: {
          status: 77,
          signal: null,
          stderr
        }
      })
      const cause = causeText(thrown)
      expect(cause).toMatch(/\b77\b/)
      expect(cause).toContain('TypeError: worker-stderr-marker')
    } finally {
      await worker.stop()
      await rm(root, { recursive: true, force: true })
    }
  })
})
