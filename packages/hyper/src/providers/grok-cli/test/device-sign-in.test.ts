import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import type * as Platform from '../../../platform/index.js'
import { createGrokServices } from '../services.js'

// 2.0.25 prints the prompt, then the link. The host is not part of the rule.
const url = 'https://vendor.example/login?stay=1'

const transcript = `Open this URL in a browser to sign in:\n\nnot a url\n\n  ${url}\n\nWaiting for the sign-in to finish...\n`

vi.mock('../../../platform/index.js', async importOriginal => {
  const original = await importOriginal<typeof Platform>()
  return {
    ...original,
    findExecutable: () => '/tmp/scratch/grok',
    runCommand: async () => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout: 'You are not authenticated.\n',
      stderr: ''
    }),
    startAttached: async () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      queueMicrotask(() => {
        stderr.write(transcript)
      })
      return {
        pid: 44,
        startedAt: 1,
        stdin,
        stdout,
        stderr,
        exited: new Promise<Platform.ProcessExit>(() => {})
      }
    },
    stopProcess: async () => {}
  }
})

vi.mock('../probe.js', () => ({
  probeGrok: async () => ({
    initialize: { kind: 'result', result: {} },
    billing: { kind: 'result', result: { subscription_tier: 'test' } }
  })
}))

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const settled = (finished: Promise<unknown>): Promise<unknown> =>
  finished.then(
    outcome => outcome,
    (error: unknown) =>
      error instanceof HyperFailure
        ? `failure: ${error.kind}`
        : `error: ${error instanceof Error ? error.message : String(error)}`
  )

test('2.x device login is the https link it printed, in the browser', async () => {
  const provider = createGrokServices({
    clientName: 'device url test',
    executable: '/tmp/scratch/grok'
  })
  try {
    const signInApi = provider.account.signIn
    if (signInApi === null) throw new Error('Grok has a device sign-in')
    const started = signInApi.start({
      signal: new AbortController().signal
    })
    await vi.advanceTimersByTimeAsync(0)
    const signIn = await started
    expect(signIn.next).toBe('in-browser')
    if (signIn.next !== 'in-browser') throw new Error('wrong sign-in lane')
    expect(signIn.url).toBe(url)
    expect(await signIn.link).toBe(url)
    await signInApi.cancel()
    await vi.advanceTimersByTimeAsync(2_000)
    await settled(signIn.finished)
  } finally {
    await provider.stopEverything()
  }
})
