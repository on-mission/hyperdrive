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
    keeper: { close: vi.fn() },
    store: { close: vi.fn(), definition: { providerId: 'fake' } }
  }
  const takeAway = createTakeAway({
    roster: { get: () => live, remove: vi.fn() },
    processes: { connect: async () => null },
    providerFor: () => undefined
  } as never)
  const diagnostic = changeDiagnostic(
    line => lines.push(line),
    'deleteSession',
    sessionId
  )
  const done = takeAway('unused', sessionId, 'active', diagnostic)
  expect(live.controller.signal.aborted).toBe(true)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({
    sessionId,
    message: expect.stringContaining('phase=pump-abort-settle state=start')
  })
  pending.resolve(null)
  await done
  expect(
    lines.map(line => line.message.match(/phase=\S+ state=\S+/)?.[0])
  ).toEqual([
    'phase=pump-abort-settle state=start',
    'phase=pump-abort-settle state=end',
    'phase=keeper-connect state=start',
    'phase=keeper-connect state=end'
  ])
  expect(
    lines.every(
      line =>
        /elapsedMs=\d+ phaseMs=\d+/.test(line.message) &&
        line.sessionId === sessionId
    )
  ).toBe(true)
})

test('diagnostic observers cannot change results and failures are marked', async () => {
  const pending = Promise.withResolvers<null>()
  const lines: Diagnostic[] = []
  const live = {
    tools: { cancelAll() {} },
    controller: new AbortController(),
    result: pending.promise,
    store: { definition: { providerId: 'fake' } }
  }
  const takeAway = createTakeAway({
    roster: { get: () => live, remove() {} },
    providerFor: () => undefined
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
  await expect(done).rejects.toBe(error)
  expect(lines[1]).toMatchObject({
    sessionId: incarnation,
    error,
    message: expect.stringContaining('phase=pump-abort-settle state=error')
  })
})
