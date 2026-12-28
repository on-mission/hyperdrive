import type * as FsPromises from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { afterEach, expect, test, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import { resetFakeProc, strangerHoldsPid } from '../../../test/fake-proc.js'
import { probeGrok } from '../probe.js'

// The probe's own cleanup runs the real `stopProcess` on a faked Linux:
// only the OS boundary is faked, `/proc` (see src/test/fake-proc.ts) and
// `process.kill`, and the spawn, which hands back a Grok that has already
// exited.

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>()
  const { fakeProcFs } = await import('../../../test/fake-proc.js')
  return { ...actual, ...fakeProcFs(actual) }
})

const child = vi.hoisted(() => ({ pid: 2_036 }))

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
  resetFakeProc()
})

// Grok exits; Node reaps it when it reports the exit, and a stranger takes
// its pid. The probe's cleanup holds only the pid, so a start-tick read now
// returns the stranger's. The child's exit is the only thing that says the
// pid is no longer Grok's: nothing is sent to it.
test('the probe’s cleanup sends no signal once Grok has exited and its pid is a stranger’s', async () => {
  const stranger = strangerHoldsPid(child.pid, 200, { exitsOnSignal: true })
  try {
    await expect(
      probeGrok({
        signal: new AbortController().signal,
        executable: '/tmp/scratch/grok',
        env: {},

        onProcess: () => undefined
      })
    ).rejects.toMatchObject({ kind: 'provider-unavailable' })
    expect(stranger.sent).toEqual([])
  } finally {
    stranger.restore()
  }
})
