import { expect, test } from 'vitest'
import { sessionId } from '../../test/fake-keeper.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import type { LiveAgent } from '../agent/live.js'
import type { Failed } from '../failed.js'
import { createRoster } from '../roster.js'

test('an agent waiter observes durable progress before or after registering', async () => {
  const completion = Promise.withResolvers<Failed | null>()
  const live = {
    store: { definition: { sessionId } },
    progress: 0,
    stopWaiters: new Set<() => void>(),
    result: completion.promise
  } as unknown as LiveAgent
  const roster = createRoster<LiveAgent>()
  const cancellation = new AbortController()
  const wait = (observed: number) =>
    endedOrWait(live, observed, roster, cancellation.signal)
  const advance = () => {
    live.progress++
    for (const wake of live.stopWaiters) wake()
  }
  roster.set(sessionId, live)

  advance()
  await expect(wait(0)).resolves.toBe('waiting')
  const waiting = wait(live.progress)
  advance()
  await expect(waiting).resolves.toBe('waiting')

  const removing = wait(live.progress)
  roster.remove(sessionId)
  await expect(removing).resolves.toBe('removed')

  roster.set(sessionId, live)
  const ending = wait(live.progress)
  completion.resolve(null)
  await expect(ending).resolves.toBeNull()

  cancellation.abort()
  await expect(wait(live.progress)).rejects.toMatchObject({
    name: 'AbortError'
  })
  expect(live.stopWaiters.size).toBe(0)
})
