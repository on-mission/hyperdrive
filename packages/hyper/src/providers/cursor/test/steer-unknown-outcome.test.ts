import { expect, test } from 'vitest'
import { startCursorSdkWorker } from '../sdk-worker.js'

const modelRow = { id: 'm', displayName: 'm' }

test('sdk worker reports unclassified steer outcomes as steer-unknown', async () => {
  const frames: unknown[] = []
  let releaseTurn = () => {}
  const worker = startCursorSdkWorker({
    sdk: {
      Cursor: { models: { list: async () => [modelRow] } },
      Agent: {
        create: async () => ({
          agentId: 'a',
          close: () => {},
          getUsage: async () => ({}),
          send: async () => ({
            wait: async () => {
              await new Promise<void>(resolve => {
                releaseTurn = resolve
              })
              return { status: 'finished' }
            },
            steer: async () => ({
              outcome: 'queued' as const,
              run: { id: 'r' }
            }),
            cancel: async () => {}
          })
        }),
        resume: async () => ({
          agentId: 'a',
          close: () => {},
          getUsage: async () => ({}),
          send: async () => ({
            wait: async () => ({ status: 'finished' }),
            cancel: async () => {}
          })
        }),
        disposeLocalStores: async () => {}
      },
      RateLimitError: class extends Error {},
      AuthenticationError: class extends Error {}
    } as never,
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
  await worker.steer('s', 'late', 'steer-1')
  releaseTurn()
  await turn
  expect(frames).toContainEqual(
    expect.objectContaining({ kind: 'steer-unknown', commandId: 'steer-1' })
  )
  expect(frames).not.toContainEqual(
    expect.objectContaining({ kind: 'steer-queued' })
  )
  expect(frames).not.toContainEqual(
    expect.objectContaining({
      kind: 'steer-result',
      commandId: 'steer-1',
      outcome: 'accepted'
    })
  )
  await worker.close()
})
