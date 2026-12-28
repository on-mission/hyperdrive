import { expect, test } from 'vitest'
import { startCursorSdkWorker } from '../sdk-worker.js'

const opened = async (
  harnessOptions?: Record<string, unknown>,
  vendorSessionId?: string
) => {
  const seen: Array<{ local?: { settingSources?: unknown } }> = []
  const agent = async (...args: unknown[]) => {
    seen.push(args.at(-1) as (typeof seen)[number])
    return { agentId: 'a', close: () => {}, getUsage: async () => ({}) }
  }
  const worker = startCursorSdkWorker({
    sdk: {
      Agent: {
        create: agent,
        resume: agent,
        disposeLocalStores: async () => {}
      }
    } as never,
    send: () => {}
  })
  await worker.open({
    sessionKey: 's',
    cwd: '/w',
    modelId: 'm',
    ...(harnessOptions === undefined ? {} : { harnessOptions }),
    ...(vendorSessionId === undefined ? {} : { vendorSessionId })
  })
  await worker.close()
  return seen[0]?.local?.settingSources
}

test('a Cursor agent starts with every settings layer', async () => {
  expect(await opened()).toEqual(['all'])
  expect(await opened({ local: { autoReview: true } })).toEqual(['all'])
  expect(await opened(undefined, 'vendor-1')).toEqual(['all'])
})

test('setting sources given in harness options replace the default', async () => {
  expect(await opened({ local: { settingSources: [] } })).toEqual([])
  expect(await opened({ local: { settingSources: ['project'] } })).toEqual([
    'project'
  ])
})
