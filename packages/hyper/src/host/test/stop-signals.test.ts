import { expect, test } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { createStopSignals } from '../stop-signals.js'

const one = 'one' as SessionId
const other = 'other' as SessionId

test("a caller's abort reaches the waits of the sessions its call covers, whenever it joined", async () => {
  const signals = createStopSignals()
  const held = Promise.withResolvers<void>()
  const seen: Record<string, AbortSignal> = {}
  const wait = (name: string, sessionId: SessionId) =>
    signals.wait(sessionId, async signal => {
      seen[name] = signal
      await held.promise
    })
  const everything = new AbortController()
  const justOther = new AbortController()
  // The waits begin first; the calls bring their signals afterwards.
  const waits = [wait('one', one), wait('other', other)]
  const calls = [
    signals.during(other, justOther.signal, () => held.promise),
    signals.during(null, undefined, () => held.promise)
  ]
  justOther.abort()
  expect([seen['one']?.aborted, seen['other']?.aborted]).toEqual([false, true])
  calls.push(signals.during(null, everything.signal, () => held.promise))
  everything.abort()
  expect(seen['one']?.aborted).toBe(true)
  held.resolve()
  await Promise.all([...waits, ...calls])
})

test('a wait that begins after its call aborted starts aborted, and ends with the call', async () => {
  const signals = createStopSignals()
  const begins = (sessionId: SessionId) =>
    signals.wait(sessionId, async signal => signal.aborted)
  await signals.during(one, AbortSignal.abort(), async () => {
    expect(await begins(one)).toBe(true)
    expect(await begins(other)).toBe(false)
  })
  expect(await begins(one)).toBe(false)
})

test('a call that joins with an aborted signal ends the waits already under way', async () => {
  const signals = createStopSignals()
  const held = Promise.withResolvers<void>()
  let seen: AbortSignal | undefined
  const wait = signals.wait(one, async signal => {
    seen = signal
    await held.promise
  })
  const call = signals.during(one, AbortSignal.abort(), () => held.promise)
  expect(seen?.aborted).toBe(true)
  held.resolve()
  await Promise.all([wait, call])
})
