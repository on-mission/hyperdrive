import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import { createCursorWorker } from '../worker-client.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

// Every spawn still happens; the rows below only keep each child, to wait on
// its real exit.
const children = vi.hoisted(() => ({
  spawned: [] as ChildProcess[],
  nextSpawn: null as ChildProcess | null
}))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const spawn = (...args: Parameters<typeof actual.spawn>): ChildProcess => {
    const child = children.nextSpawn ?? actual.spawn(...args)
    children.nextSpawn = null
    children.spawned.push(child)
    return child
  }
  return { ...actual, spawn }
})

const lastSpawned = (): ChildProcess => {
  const child = children.spawned.at(-1)
  if (child === undefined) throw new Error('nothing was spawned')
  return child
}

// A worker that reads nothing, so `close` and the end of its input go
// unanswered, and that ignores SIGTERM, so `stop()` waits out both of its
// timers and its kill does not end it.
const writeSlowWorker = async (root: string): Promise<string> => {
  const path = join(root, 'slow-worker')
  await writeFile(path, "#!/bin/sh\ntrap '' TERM\nexec sleep 60\n", {
    mode: 0o755
  })
  return path
}

// A child's `error`, or its stdin's, with no listener is an uncaught
// exception, and that ends the Hyper process. These rows run a real worker
// spawn; only `process.execPath`, the program the worker is spawned as, is
// pointed elsewhere, and it is restored before each row ends.

// Blocks this thread, so Node cannot see the child's exit: the child is dead
// but not reaped, and its pipe is still the worker's.

// An `error` emitted for a failed spawn or write lands a turn later.

describe('Cursor worker child failures', () => {
  it('an old worker that outlives stop() does not end the call that replaced it', async () => {
    const root = await mkdtemp('/tmp/cursor-worker-outlived-')
    const execPath = process.execPath
    const worker = createCursorWorker(root, process.execPath)
    const old: { child: ChildProcess | null } = { child: null }
    try {
      await writeSdkStandIn(root)
      process.execPath = await writeSlowWorker(root)
      worker.setNodeBinary(process.execPath)
      const first = worker.call('status')
      process.execPath = execPath
      worker.setNodeBinary(execPath)
      old.child = lastSpawned()
      const outcome = first.catch((error: unknown) => error)
      await worker.stop()
      // stop() gave up on it: still alive, and no longer the worker's.
      expect(old.child.exitCode).toBeNull()
      expect(old.child.signalCode).toBeNull()
      expect(worker.isRunning).toBe(false)

      const replacement = worker.call('status')
      const exited = once(old.child, 'exit')
      // The old child's exit lands while the replacement's call is pending.
      old.child.kill('SIGKILL')
      await exited
      expect(worker.isRunning).toBe(true)
      expect(worker.generation).toBe(2)
      expect(await replacement).toMatchObject({ status: 'logged-out' })
      // The old child's own call still ends with it.
      expect(await outcome).toMatchObject({ kind: 'cancelled' })
    } finally {
      process.execPath = execPath
      old.child?.kill('SIGKILL')
      await worker.stop()
      await rm(root, { recursive: true, force: true })
    }
  }, 10_000)

  // A failed spawn emits `error` and never `exit`. stop() that waits only for
  // `exit` sits out its kill timer on a child that was never there.
})

// A worker that reads the request, writes `stderr` to its stderr and ends:
// with `exit <code>`, or killed by `kill -<signal>`. Reading first means the
// request is in the pipe before the worker ends, so the call is rejected by
// the worker's end and not by a write to a closed pipe.
const writeFailingWorker = async (
  root: string,
  stderr: string,
  end: string
): Promise<string> => {
  const text = join(root, 'worker-stderr.txt')
  await writeFile(text, stderr)
  const path = join(root, 'failing-worker')
  await writeFile(path, `#!/bin/sh\nread line\ncat '${text}' >&2\n${end}\n`, {
    mode: 0o755
  })
  return path
}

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

const failedCall = async (
  worker: ReturnType<typeof createCursorWorker>,
  program: string
): Promise<unknown> => {
  const execPath = process.execPath
  process.execPath = program
  worker.setNodeBinary(program)
  const failed = worker.call('status')
  process.execPath = execPath
  worker.setNodeBinary(execPath)
  return failed.catch((error: unknown) => error)
}

// A failed spawn or exit reports the native process evidence verbatim.
describe('a Cursor worker failure says why the worker ended', () => {
  it('a non-zero exit carries the exit code and complete stderr', async () => {
    const root = await mkdtemp('/tmp/cursor-worker-why-exit-')
    const worker = createCursorWorker(root, process.execPath)
    try {
      await writeSdkStandIn(root)
      const program = await writeFailingWorker(
        root,
        'loading the SDK\nTypeError: worker-stderr-marker\n',
        'exit 77'
      )
      const thrown = await failedCall(worker, program)
      expect(thrown).toBeInstanceOf(HyperFailure)
      expect(thrown).toMatchObject({
        kind: 'provider-unavailable',
        provider: 'cursor',
        message: expect.stringContaining('TypeError: worker-stderr-marker'),
        raw: {
          status: 77,
          signal: null,
          stderr: 'loading the SDK\nTypeError: worker-stderr-marker\n'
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
