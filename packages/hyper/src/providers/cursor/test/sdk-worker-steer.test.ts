import { expect, test } from 'vitest'
import { startCursorSdkWorker } from '../sdk-worker.js'

const modelRow = { id: 'm', displayName: 'm' }

type RunHandle = {
  wait: () => Promise<{ status: 'finished' }>
  steer?: (text: string) => Promise<string>
  cancel: () => Promise<void>
}

const heldRun = (
  onTurn: (release: () => void) => void,
  steer: (text: string) => Promise<string>
): RunHandle => ({
  wait: async () => {
    await new Promise<void>(resolve => onTurn(resolve))
    return { status: 'finished' }
  },
  steer,
  cancel: async () => {}
})

const stubSdk = (send: () => Promise<RunHandle>) =>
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

test('steer accepted after the turn ends when sdk steer resolves late', async () => {
  const frames: unknown[] = []
  let releaseTurn = () => {}
  let resolveSteer: ((value: string) => void) | undefined
  const worker = startCursorSdkWorker({
    sdk: stubSdk(async () =>
      heldRun(
        release => {
          releaseTurn = release
        },
        () =>
          new Promise<string>(resolve => {
            resolveSteer = resolve
          })
      )
    ),
    send: frame => frames.push(frame)
  })
  await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
  const turn = worker.sendTurn({
    sessionKey: 's',
    text: 'hi',
    modelId: 'm',
    hostTools: []
  })
  await new Promise(resolve => setImmediate(resolve))
  const steering = worker.steer('s', 'late', 'late')
  releaseTurn()
  await turn
  resolveSteer?.('complete_delivered')
  await steering
  expect(frames).toContainEqual({
    kind: 'steer-result',
    commandId: 'late',
    outcome: 'accepted'
  })
  await worker.close()
})

test('the SDK worker passes an image message to Cursor intact', async () => {
  const seen: unknown[] = []
  const sdk = {
    Cursor: { models: { list: async () => [modelRow] } },
    Agent: {
      create: async () => ({
        agentId: 'a',
        close: () => {},
        getUsage: async () => ({}),
        send: async (message: unknown) => {
          seen.push(message)
          return {
            wait: async () => ({ status: 'finished' }),
            cancel: async () => {}
          }
        }
      }),
      disposeLocalStores: async () => {}
    },
    RateLimitError: class extends Error {},
    AuthenticationError: class extends Error {}
  }
  const worker = startCursorSdkWorker({ sdk: sdk as never, send: () => {} })
  try {
    await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
    await worker.sendTurn({
      sessionKey: 's',
      text: '',
      modelId: 'm',
      hostTools: [],
      images: [{ data: 'eA==', mimeType: 'image/png' }]
    })
    expect(seen).toEqual([
      { text: '', images: [{ data: 'eA==', mimeType: 'image/png' }] }
    ])
  } finally {
    await worker.close()
  }
})
