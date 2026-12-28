import { PassThrough } from 'node:stream'
import { afterEach, expect, test, vi } from 'vitest'
import { ClaudeStdout } from '../stdout.js'

// Streams and timers only: no process, no path, so no platform is pinned.

afterEach(() => {
  vi.useRealTimers()
})

const harness = () => {
  const child = new PassThrough()
  const sdk = new PassThrough()
  const received: string[] = []
  sdk.on('data', (chunk: Buffer | string) => received.push(chunk.toString()))
  const output = ClaudeStdout.bridge({ child, sdk })
  return { child, sdk, received, output }
}

const ended = (stream: PassThrough): Promise<void> =>
  new Promise<void>(resolve => stream.once('end', resolve))

test('an exit before the child stdout ends leaves the stream open and delivers the line written before the end', async () => {
  const run = harness()
  run.child.cork()
  run.child.write('{"type":"result"}\n')
  run.output.childExited()
  expect(run.sdk.writableEnded).toBe(false)
  run.child.uncork()
  run.child.end()
  await ended(run.sdk)
  expect(run.received).toEqual(['{"type":"result"}\n'])
})

test('bytes the child stream already holds when the bound fires are delivered before the end', async () => {
  vi.useFakeTimers()
  const child = new PassThrough()
  // A reader that is behind: it takes one byte and then nothing, so the pipe
  // backs up into the child's stream.
  const sdk = new PassThrough({ highWaterMark: 1 })
  ClaudeStdout.bridge({ child, sdk }).childExited()
  child.write('x'.repeat(64 * 1024))
  child.write('{"type":"result"}\n')
  await vi.advanceTimersByTimeAsync(ClaudeStdout.drainMs - 1)
  expect(child.readableLength).toBeGreaterThan(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(sdk.writableEnded).toBe(true)
  expect(child.destroyed).toBe(true)
  const received: string[] = []
  sdk.on('data', (chunk: Buffer | string) => received.push(chunk.toString()))
  await ended(sdk)
  expect(received.join('').endsWith('{"type":"result"}\n')).toBe(true)
  expect(received.join('')).toHaveLength(64 * 1024 + 18)
})
