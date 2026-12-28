import { expect, test } from 'vitest'
import { startCursorSdkWorker } from '../sdk-worker.js'

test('prompts without cached model metadata bypass a hanging model list', async () => {
  let listCalls = 0
  const agent = {
    agentId: 'agent-1',
    close: () => {},
    getUsage: async () => ({}),
    send: async () => ({
      wait: async () => ({ status: 'finished' }),
      cancel: async () => {}
    })
  }
  const worker = startCursorSdkWorker({
    sdk: {
      Cursor: {
        models: {
          list: async () => {
            listCalls++
            return new Promise<never>(() => {})
          }
        }
      },
      Agent: {
        create: async () => agent,
        resume: async () => agent,
        disposeLocalStores: async () => {}
      },
      RateLimitError: class extends Error {},
      AuthenticationError: class extends Error {}
    } as never,
    send: () => {}
  })
  await worker.open({ sessionKey: 's', cwd: '/work', modelId: 'grok-4.7' })
  await worker.sendTurn({
    sessionKey: 's',
    text: 'first',
    modelId: 'grok-4.7',
    effort: 'high',
    hostTools: []
  })
  await worker.sendTurn({
    sessionKey: 's',
    text: 'second',
    modelId: 'grok-4.7',
    effort: 'low',
    hostTools: []
  })
  expect(listCalls).toBe(0)
  await worker.close()
})
