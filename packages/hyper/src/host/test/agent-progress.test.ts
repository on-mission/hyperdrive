import { expect, test } from 'vitest'
import { endedOrWait, noteProgress } from '../agent/ended-or-wait.js'
import type { LiveAgent } from '../agent/live.js'
import type { Failed } from '../failed.js'

test('an agent waiter observes durable progress before or after registering', async () => {
  const completion = Promise.withResolvers<Failed | null>()
  const live = {
    progress: 0,
    stopWaiters: new Set<() => void>(),
    result: completion.promise
  } as unknown as LiveAgent
  const cancellation = new AbortController()
  const wait = (observed: number) =>
    endedOrWait(live, observed, cancellation.signal)

  noteProgress(live)
  await expect(wait(0)).resolves.toBe('waiting')
  const waiting = wait(live.progress)
  noteProgress(live)
  await expect(waiting).resolves.toBe('waiting')

  const cancelled = wait(live.progress)
  cancellation.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })

  const ending = endedOrWait(live, live.progress, new AbortController().signal)
  completion.resolve(null)
  await expect(ending).resolves.toBeNull()
  expect(live.stopWaiters.size).toBe(0)
})
