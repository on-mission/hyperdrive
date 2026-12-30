import { expect, test, vi } from 'vitest'
import type { Diagnostic } from '../../manager/public.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { changeDiagnostic } from '../change/diagnostic.js'
import { createTakeAway } from '../change/take-away.js'

test('deletion reports a waiting pump and continues after it settles', async () => {
  const lines: Diagnostic[] = []
  const pending = Promise.withResolvers<null>()
  const live = {
    tools: { cancelAll: vi.fn() },
    controller: new AbortController(),
    result: pending.promise,
    dispose: vi.fn(),
    store: { definition: { providerId: 'fake' } }
  }
  const takeAway = createTakeAway({
    roster: { get: () => live, remove: vi.fn() },
    processes: { connect: async () => null, exited: async () => {} },
    lifecycle: { attachSignal: () => undefined },
    providerFor: () => undefined
  } as never)
  const diagnostic = changeDiagnostic(
    line => lines.push(line),
    'deleteSession',
    sessionId
  )
  const done = takeAway('unused', sessionId, 'active', diagnostic)
  expect(live.controller.signal.aborted).toBe(true)
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatchObject({
    sessionId,
    message: expect.stringContaining('phase=pump-abort-settle state=start')
  })
  // The connection opens while the pump still settles.
  await vi.waitFor(() => expect(lines).toHaveLength(3))
  pending.resolve(null)
  await done
  expect(
    lines.map(line => line.message.match(/phase=\S+ state=\S+/)?.[0])
  ).toEqual([
    'phase=pump-abort-settle state=start',
    'phase=keeper-connect state=start',
    'phase=keeper-connect state=end',
    'phase=pump-abort-settle state=end'
  ])
  expect(
    lines.every(
      line =>
        /elapsedMs=\d+ phaseMs=\d+/.test(line.message) &&
        line.sessionId === sessionId
    )
  ).toBe(true)
})

test.each([
  false,
  true
])('a rejected pump still stops the Keeper (stop fails: %s)', async stopFails => {
  const pending = Promise.withResolvers<null>()
  const lines: Diagnostic[] = []
  const live = {
    recordSaved: true,
    tools: { cancelAll() {} },
    controller: new AbortController(),
    result: pending.promise,
    dispose: vi.fn(),
    store: { definition: { providerId: 'fake' } }
  }
  const keeper = { close: vi.fn() }
  const stopError = Error('stop failed')
  const stop = vi.fn(async () => {
    if (stopFails) throw stopError
  })
  const signal = new AbortController().signal
  const takeAway = createTakeAway({
    roster: { get: () => live, remove() {} },
    processes: { connect: async () => keeper, exited: async () => {}, stop },
    lifecycle: { attachSignal: () => undefined },
    stopSignals: {
      wait: (_id: string, action: (signal: AbortSignal) => Promise<void>) =>
        action(signal)
    },
    providerFor: () => ({ id: 'fake' })
  } as never)
  const diagnostic = changeDiagnostic(
    line => {
      lines.push(line)
      throw Error('observer')
    },
    'stopAgent',
    incarnation
  )
  const done = takeAway('unused', sessionId, 'active', diagnostic)
  const error = Error('pump failed')
  pending.reject(error)
  if (stopFails) {
    await expect(done).rejects.toMatchObject({
      cause: error,
      errors: [error, stopError]
    })
  } else {
    await expect(done).rejects.toBe(error)
  }
  expect(live.dispose).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledWith(
    keeper,
    diagnostic,
    { id: 'fake' },
    signal,
    undefined
  )
  expect(keeper.close).toHaveBeenCalledOnce()
  expect(lines).toContainEqual(
    expect.objectContaining({
      sessionId: incarnation,
      error,
      message: expect.stringContaining('phase=pump-abort-settle state=error')
    })
  )
})
