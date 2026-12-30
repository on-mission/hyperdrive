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
const fixture = (attach: () => AttachOne, lost = true) => {
  const attachOne = vi.fn(async () => {
    const result = attach()
    if (lost && result.state === 'failed')
      retries.keeperLost(sessionId, result.detail.failure, false)
    return result
  })
  const onFailure = vi.fn()
  const keeper = { close: vi.fn() }
  const connect = vi.fn(async (): Promise<typeof keeper | null> => keeper)
  const stop = vi.fn(async () => {})
  const retries = createExitRetries({
    attachOne,
    onFailure,
    processes: { connect, stop } as never,
    lifecycle: {
      acceptsCommands: () => true,
      hostSignal: () => new AbortController().signal
    }
  })
  const start = () =>
    retries.keeperLost(sessionId, failure('watch-closed', 'lost').failure, true)
  return { attachOne, onFailure, retries, start, keeper, connect, stop }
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
  const again = attachOne.getMockImplementation()!
  attachOne.mockImplementation(async () => {
    waits.push((Date.now() - last) / 1000)
    last = Date.now()
    return again()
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

test('does not repeat a failure that did not lose the Keeper', async () => {
  const { attachOne, onFailure, start } = fixture(
    () => ({ state: 'failed', detail: failure('fold-failed', 'unreadable') }),
    false
  )
  start()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(attachOne).toHaveBeenCalledTimes(1)
  expect(onFailure).toHaveBeenCalledOnce()
})

test('retries only the stop until the Keeper is gone', async () => {
  const { attachOne, onFailure, retries, connect, stop, keeper } = fixture(() =>
    failed('lost')
  )
  stop.mockRejectedValueOnce(new Error('refused'))
  stop.mockRejectedValueOnce(new Error('refused'))
  retries.stopFailed(sessionId, 'directory')
  // The attachment that saved the record reports only after it.
  retries.saved(sessionId)
  await vi.advanceTimersByTimeAsync(3000)
  expect(stop).toHaveBeenCalledTimes(3)
  expect(keeper.close).toHaveBeenCalledTimes(3)
  expect(onFailure).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(connect).toHaveBeenCalledTimes(3)
  connect.mockResolvedValue(null)
  retries.stopFailed(sessionId, 'directory')
  await vi.advanceTimersByTimeAsync(300_000)
  expect(connect).toHaveBeenCalledTimes(4)
  expect(stop).toHaveBeenCalledTimes(3)
  expect(attachOne).not.toHaveBeenCalled()
})
