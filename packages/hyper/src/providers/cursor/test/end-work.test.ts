import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import type { RecordEntry } from '../../../keeper/record.js'
import { endRunningWork } from '../end-work.js'
import { stdio } from '../state.js'
import { serveCursorWorker } from '../worker-stdio.js'

const entry = (bytes: Uint8Array): RecordEntry => ({
  kind: 'bytes',
  stamp: { seq: 1, formatVersion: 1, wallMs: 0, monoMs: 0 },
  connection: stdio,
  dir: 'in',
  opId: null,
  bytes
})

const serve = (cancel: () => Promise<void>, sent = () => {}) => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const chunks: Buffer[] = []
  stdout.on('data', chunk => chunks.push(chunk))
  serveCursorWorker({
    stdin,
    stdout,
    sdk: {
      Cursor: { models: { list: async () => [{ id: 'm', displayName: 'm' }] } },
      Agent: {
        create: async () => ({
          agentId: 'a',
          close: () => {},
          getUsage: async () => ({}),
          send: async () => {
            sent()
            return { wait: () => new Promise(() => {}), cancel }
          }
        }),
        disposeLocalStores: async () => {}
      },
      RateLimitError: class extends Error {},
      AuthenticationError: class extends Error {}
    } as never
  })
  return { stdin, chunks }
}

test('the worker cancels its runs when asked to end its work, and its answer reads as ended', async () => {
  const cancelled = Promise.withResolvers<void>()
  const cancel = vi.fn(() => cancelled.promise)
  const sent = vi.fn()
  const { stdin, chunks } = serve(cancel, sent)
  const line = (frame: unknown) => stdin.write(`${JSON.stringify(frame)}\n`)
  line({ kind: 'open', sessionKey: 's', cwd: '/w', modelId: 'm' })
  await vi.waitFor(() => expect(chunks.length).toBeGreaterThan(0))
  line({ kind: 'prompt', sessionKey: 's', text: 'go', modelId: 'm' })
  await vi.waitFor(() => expect(sent).toHaveBeenCalled())
  const request = endRunningWork()
  stdin.write(request.bytes)
  await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
  // Nothing says ended while the cancel is still under way.
  const before = Buffer.concat(chunks.splice(0))
  expect(request.ended(entry(before))).toBe(false)
  cancelled.resolve()
  await vi.waitFor(() => expect(chunks.length).toBeGreaterThan(0))
  const answer = Buffer.concat(chunks)
  // A chunk can end partway through the answer.
  expect(request.ended(entry(answer.subarray(0, 5)))).toBe(false)
  expect(request.ended(entry(answer.subarray(5)))).toBe(true)
})

test('a worker that does not know the request reads as ended', async () => {
  const { stdin, chunks } = serve(async () => {})
  // What a worker launched before `end-work` existed does with it.
  stdin.write(`${JSON.stringify({ kind: 'not-a-command' })}\n`)
  await vi.waitFor(() => expect(chunks.length).toBeGreaterThan(0))
  expect(endRunningWork().ended(entry(Buffer.concat(chunks)))).toBe(true)
})
