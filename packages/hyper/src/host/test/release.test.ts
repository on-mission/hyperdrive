import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { sessionId } from '../../test/fake-keeper.js'
import type { LiveAgent } from '../agent/live.js'
import { createAllSessions } from '../all-sessions.js'
import { createRoster } from '../roster.js'

const fixture = (settled = async () => {}) => {
  const roster = createRoster<LiveAgent>()
  const releaseHistoryReaders = vi.fn()
  const { release } = createAllSessions({
    roster,
    files: { releaseHistoryReaders },
    attach: { settled: async () => {} },
    lifecycle: {
      settled,
      release: async ({
        end,
        close
      }: {
        end: () => Promise<void>
        close: () => void
      }) => {
        try {
          await end()
        } finally {
          close()
        }
      }
    }
  } as never)
  const register = (id: SessionId) => {
    const pending = Promise.withResolvers<null>()
    const live = {
      result: pending.promise,
      controller: new AbortController(),
      tools: { forget: vi.fn() },
      dispose: vi.fn()
    }
    roster.set(id, live as never)
    return { ...pending, ...live }
  }
  return { roster, release, register, releaseHistoryReaders }
}

test('release aborts and disposes an agent registered during tracked startup', async () => {
  const waitingForStart = Promise.withResolvers<void>()
  const startup = Promise.withResolvers<void>()
  const { release, register, roster, releaseHistoryReaders } = fixture(() => {
    waitingForStart.resolve()
    return startup.promise
  })
  const done = release()
  await waitingForStart.promise
  const late = register(sessionId)
  startup.resolve()
  await vi.waitFor(() => expect(late.controller.signal.aborted).toBe(true))
  expect(late.dispose).not.toHaveBeenCalled()
  late.resolve(null)
  await done
  expect(late.dispose).toHaveBeenCalledOnce()
  expect(releaseHistoryReaders).toHaveBeenCalledOnce()
  expect(roster.all()).toEqual([])
})

test('release lets the other pump finish flushing when one pump rejects', async () => {
  const { release, register, roster, releaseHistoryReaders } = fixture()
  const failed = register(sessionId)
  const flushing = register('flushing' as SessionId)
  const failure = Error('pump failed')
  const done = release()
  const rejected = vi.fn()
  void done.catch(rejected)

  await vi.waitFor(() => expect(flushing.controller.signal.aborted).toBe(true))
  failed.reject(failure)
  // Give release a turn to observe the rejection while the other pump waits.
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(rejected).not.toHaveBeenCalled()
  expect(releaseHistoryReaders).not.toHaveBeenCalled()
  expect(flushing.dispose).not.toHaveBeenCalled()

  flushing.resolve(null)
  await expect(done).rejects.toBe(failure)
  expect(releaseHistoryReaders).toHaveBeenCalledOnce()
  expect(failed.dispose).toHaveBeenCalledOnce()
  expect(flushing.dispose).toHaveBeenCalledOnce()
  expect(roster.all()).toEqual([])
})
