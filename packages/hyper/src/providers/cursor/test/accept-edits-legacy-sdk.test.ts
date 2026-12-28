import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import {
  acceptEditsRequiresSdkMessage,
  startCursorSdkWorker
} from '../sdk-worker.js'
import { serveCursorWorker } from '../worker-stdio.js'

const minimalSdk = {
  Cursor: { models: { list: async () => [] } },
  Agent: {
    create: async () => {
      throw new Error('Agent.create must not run for legacy accept-edits')
    },
    resume: async () => {
      throw new Error('Agent.resume must not run for legacy accept-edits')
    },
    disposeLocalStores: async () => {}
  },
  RateLimitError: class extends Error {},
  AuthenticationError: class extends Error {}
} as never

test('worker open rejects accept-edits when tool approval is unsupported', async () => {
  const frames: unknown[] = []
  const worker = startCursorSdkWorker({
    sdk: minimalSdk,
    toolApproval: false,
    send: frame => frames.push(frame)
  })
  await expect(
    worker.open({
      sessionKey: 's',
      cwd: '/w',
      modelId: 'composer-2.5',
      permission: 'accept-edits'
    })
  ).rejects.toThrow(acceptEditsRequiresSdkMessage)
  expect(frames).toEqual([])
})

test('stdio open rejects accept-edits without SDK 1.6.1', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames: Array<Record<string, unknown>> = []
  let buffer = ''
  stdout.on('data', chunk => {
    buffer += String(chunk)
    let end = buffer.indexOf('\n')
    while (end >= 0) {
      frames.push(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>)
      buffer = buffer.slice(end + 1)
      end = buffer.indexOf('\n')
    }
  })
  serveCursorWorker({
    stdin,
    stdout,
    sdk: minimalSdk,
    toolApproval: false
  })
  stdin.write(
    `${JSON.stringify({
      kind: 'open',
      sessionKey: 's',
      cwd: '/w',
      modelId: 'composer-2.5',
      permission: 'accept-edits'
    })}\n`
  )
  await vi.waitFor(() =>
    expect(
      frames.some(frame => frame['message'] === acceptEditsRequiresSdkMessage)
    ).toBe(true)
  )
})
