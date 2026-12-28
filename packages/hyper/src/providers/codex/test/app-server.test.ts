import type * as FsPromises from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { afterEach, expect, test, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import { resetFakeProc, strangerHoldsPid } from '../../../test/fake-proc.js'
import { openAppServer } from '../app-server.js'

// The app server's own cleanup runs the real `stopProcess` on a faked
// Linux: only the OS boundary is faked, `/proc` (see src/test/fake-proc.ts)
// and `process.kill`, and the spawn, which hands back a child that has
// already exited.

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>()
  const { fakeProcFs } = await import('../../../test/fake-proc.js')
  return { ...actual, ...fakeProcFs(actual) }
})

const child = vi.hoisted(() => ({ pid: 2_034 }))

vi.mock('../../../platform/index.js', async importOriginal => ({
  ...(await importOriginal<typeof Platform>()),
  startAttached: async (): Promise<Platform.RunningProcess> => ({
    pid: child.pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exited: Promise.resolve({ status: 0, signal: null })
  })
}))

afterEach(() => {
  vi.useRealTimers()
  resetFakeProc()
})

// Codex exits; Node reaps it when it reports the exit, and a stranger takes
// its pid (signalled by pid: it leads no group of that number). The cleanup that follows
// holds only the pid, so a start-tick read now returns the stranger's. The
// child's exit is the only thing that says the pid is no longer Codex's:
// nothing is sent to it.
test('the app server’s cleanup sends no signal once Codex has exited and its pid is a stranger’s', async () => {
  const server = await openAppServer({
    clientName: 'hyper-test',
    executable: '/tmp/scratch/codex'
  })
  // Codex's exit is seen; the stranger takes the pid after.
  await server.closed
  const stranger = strangerHoldsPid(child.pid, 200)
  vi.useFakeTimers()
  try {
    const stopped = server.stop()
    // Past SIGTERM's grace and SIGKILL's check, were either sent.
    await vi.advanceTimersByTimeAsync(6_100)
    await stopped
    expect(stranger.sent).toEqual([])
  } finally {
    stranger.restore()
  }
})
