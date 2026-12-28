import { expect, test } from 'vitest'
import { startCursorSdkWorker } from '../sdk-worker.js'

const modelRow = { id: 'm', displayName: 'm' }

const stubSdk = (
  send: () => Promise<{
    wait: () => Promise<{ status: string }>
    steer?: (text: string) => Promise<string>
    cancel: () => Promise<void>
  }>
) =>
  ({
    Cursor: { models: { list: async () => [modelRow] } },
    Agent: {
      create: async () => ({
        agentId: 'a',
        close: () => {},
        getUsage: async () => ({}),
        send
      }),
      resume: async () => ({
        agentId: 'a',
        close: () => {},
        getUsage: async () => ({}),
        send
      }),
      disposeLocalStores: async () => {}
    },
    RateLimitError: class extends Error {},
    AuthenticationError: class extends Error {}
  }) as never

test('queued startup steer does not block run.wait', async () => {
  const frames: unknown[] = []
  let releaseSend: (() => void) | undefined
  let sendEntered = false
  let waitEntered = false
  const worker = startCursorSdkWorker({
    sdk: stubSdk(async () => {
      sendEntered = true
      await new Promise<void>(resolve => {
        releaseSend = resolve
      })
      return {
        wait: async () => {
          waitEntered = true
          return { status: 'finished' }
        },
        steer: () => new Promise<string>(() => {}),
        cancel: async () => {}
      }
    }),
    send: frame => frames.push(frame)
  })
  await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
  worker.beginPrompt('s')
  const turn = worker.sendTurn({
    sessionKey: 's',
    text: 'hi',
    modelId: 'm',
    hostTools: []
  })
  while (!sendEntered) await new Promise(resolve => setImmediate(resolve))
  void worker.steer('s', 'queued', 'steer-2')
  releaseSend?.()
  await turn
  expect(waitEntered).toBe(true)
  expect(
    frames.some(
      frame =>
        typeof frame === 'object' &&
        frame !== null &&
        (frame as { kind?: string }).kind === 'turn-finished'
    )
  ).toBe(true)
  expect(
    frames.some(
      frame =>
        typeof frame === 'object' &&
        frame !== null &&
        (frame as { commandId?: string }).commandId === 'steer-2'
    )
  ).toBe(false)
  await worker.close()
})

test('a steer that may have landed before an SDK error is unknown and preserves the error', async () => {
  const frames: unknown[] = []
  const delivered: string[] = []
  let releaseSend: (() => void) | undefined
  let sendEntered = false
  const worker = startCursorSdkWorker({
    sdk: stubSdk(async () => {
      sendEntered = true
      await new Promise<void>(resolve => {
        releaseSend = resolve
      })
      return {
        wait: async () => ({ status: 'finished' }),
        steer: async (text: string) => {
          delivered.push(text)
          throw new Error('steer failed')
        },
        cancel: async () => {}
      }
    }),
    send: frame => frames.push(frame)
  })
  await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
  worker.beginPrompt('s')
  const turn = worker.sendTurn({
    sessionKey: 's',
    text: 'hi',
    modelId: 'm',
    hostTools: []
  })
  while (!sendEntered) await new Promise(resolve => setImmediate(resolve))
  void worker.steer('s', 'queued', 'steer-throw')
  releaseSend?.()
  await turn
  await new Promise(resolve => setImmediate(resolve))
  expect(frames).toContainEqual({
    kind: 'steer-unknown',
    commandId: 'steer-throw',
    error: expect.objectContaining({ message: 'steer failed' })
  })
  expect(delivered).toEqual(['queued'])
  await worker.close()
})
