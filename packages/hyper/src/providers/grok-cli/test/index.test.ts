import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import type * as Platform from '../../../platform/index.js'
import { createGrokServices } from '../services.js'

vi.mock('../../../platform/index.js', async importOriginal => {
  const original = await importOriginal<typeof Platform>()
  return {
    ...original,
    findExecutable: () => '/tmp/scratch/grok',
    runCommand: async (input: { argv: readonly string[] }) => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout:
        input.argv.at(-1) === '--version'
          ? 'grok 1.0.104\n'
          : 'You are not authenticated.\n',
      stderr: ''
    }),
    startAttached: async () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      queueMicrotask(() => {
        stdout.write(
          'https://accounts.x.ai/oauth2/device?user_code=ABCD-1234&state=S0meState&code=true&code_challenge=Ch4ll&code_challenge_method=S256\n'
        )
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

test('the sign-in link and code are the ones grok printed, byte for byte', async () => {
  const provider = createGrokServices({
    clientName: 'sign-in link test',
    executable: '/tmp/scratch/grok'
  })
  try {
    const started = provider.account.signIn!.start({
      signal: new AbortController().signal
    })
    await vi.advanceTimersByTimeAsync(0)
    const signIn = await started
    expect(signIn.url).toBe(
      'https://accounts.x.ai/oauth2/device?user_code=ABCD-1234&state=S0meState&code=true&code_challenge=Ch4ll&code_challenge_method=S256'
    )
    expect(signIn.code).toBe('ABCD-1234')
    await provider.account.signIn!.cancel()
    await vi.advanceTimersByTimeAsync(2_000)
    await settled(signIn.finished)
  } finally {
    await provider.stopEverything()
  }
})
