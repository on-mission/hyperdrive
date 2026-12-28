import { inject, vi } from 'vitest'

// Points each test file at the run's temporary state folder, made by
// `state-home.run-setup.ts`, so nothing a test writes lands in a real home
// folder. Re-applied per file: process.env outlives a file within one worker.
process.env['XDG_STATE_HOME'] = inject('hyperStateHome')

// Vitest 3 defaults waitFor to one second. Keep explicit call timeouts, but
// allow event and state polling a longer window on loaded workers.
const waitForMarker = '__hyperWaitForDefaultTimeout'
type MarkedWaitFor = typeof vi.waitFor & { [waitForMarker]?: true }
const currentWaitFor = vi.waitFor as MarkedWaitFor
if (!currentWaitFor[waitForMarker]) {
  const originalWaitFor = vi.waitFor.bind(vi)
  const waitForWithDefault = ((
    callback: Parameters<typeof vi.waitFor>[0],
    options?: Parameters<typeof vi.waitFor>[1]
  ) => {
    if (typeof options === 'number') return originalWaitFor(callback, options)
    return originalWaitFor(callback, {
      ...options,
      timeout: options?.timeout ?? 20_000
    })
  }) as MarkedWaitFor
  Object.defineProperty(waitForWithDefault, waitForMarker, { value: true })
  vi.waitFor = waitForWithDefault
}
