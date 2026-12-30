import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { sessionId } from '../../test/fake-keeper.js'
import type { AttachOne } from '../change/attach.js'
import { createExitRetries } from '../change/exit-retries.js'
import { failure } from '../failed.js'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const failed = (message: string): AttachOne => ({
  state: 'failed',
  detail: failure('watch-closed', message)
})
const fixture = (attach: () => AttachOne) => {
  const attachOne = vi.fn(async () => attach())
  const onFailure = vi.fn()
  const retries = createExitRetries({
    attachOne,
    onFailure,
    lifecycle: {
      acceptsCommands: () => true,
      hostSignal: () => new AbortController().signal
    }
  })
  const start = () =>
    retries.start(sessionId, failure('watch-closed', 'lost').failure)
  return { attachOne, onFailure, retries, start }
}

test('retries at once, then backs off to a minute, and reports only a new failure', async () => {
  let message = 'lost'
  const { attachOne, onFailure, start } = fixture(() => failed(message))
  start()
  start()
  await vi.advanceTimersByTimeAsync(0)
  expect(attachOne).toHaveBeenCalledTimes(1)
  const waits: number[] = []
  let last = Date.now()
  attachOne.mockImplementation(async () => {
    waits.push((Date.now() - last) / 1000)
    last = Date.now()
    return failed(message)
  })
  await vi.advanceTimersByTimeAsync(183_000)
  expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60])
  expect(onFailure).not.toHaveBeenCalled()
  message = 'another reason'
  await vi.advanceTimersByTimeAsync(120_000)
  expect(onFailure).toHaveBeenCalledOnce()
})

test('stops once an attachment works, and once cancelled', async () => {
  let state: AttachOne = { state: 'skipped' }
  const { attachOne, retries, start } = fixture(() => state)
  start()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(attachOne).toHaveBeenCalledTimes(1)
  state = failed('lost')
  start()
  await vi.advanceTimersByTimeAsync(0)
  retries.cancelAll()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(attachOne).toHaveBeenCalledTimes(2)
})

test('goes on after a stop that took over fails, and not after one that works', async () => {
  const { attachOne, retries, start } = fixture(() => failed('lost'))
  start()
  await vi.advanceTimersByTimeAsync(0)
  await expect(
    retries.takeOver(sessionId, async () => {
      throw new Error('not stopped')
    })
  ).rejects.toThrow('not stopped')
  await vi.advanceTimersByTimeAsync(0)
  expect(attachOne).toHaveBeenCalledTimes(2)
  await retries.takeOver(sessionId, async () => undefined)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(attachOne).toHaveBeenCalledTimes(2)
})
