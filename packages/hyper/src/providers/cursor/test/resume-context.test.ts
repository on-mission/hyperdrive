import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const start = {
  nodeBinary: process.execPath,
  mode: 'new' as const,
  folder: '/work',
  sessionId: 'session' as SessionId,
  incarnation,
  settings: {
    model: 'grok-4.7',
    appendSystemPrompt: 'KEEP'
  },
  tools: { hash: '', tools: [] }
}

test('opened closed and reopened includes instructions on the first prompt once', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  let state = bundle.agent.fold.initial(start).state
  state.opened = true
  state.agentId = 'agent-1'
  state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: start.folder,
    sessionId: start.sessionId,
    incarnation,
    settings: start.settings,
    tools: start.tools,
    resume: { vendorSessionId: 'agent-1' },
    body: null
  }).state
  expect(state.context).toBe('KEEP')
  const prompt = bundle.agent.driver.encode(
    { ...state, opened: true },
    { type: 'prompt', text: 'first after reopen' },
    't1'
  )
  if (!Array.isArray(prompt)) throw new Error('prompt refused')
  const frame = JSON.parse(Buffer.from(prompt[0]!.bytes).toString('utf8')) as {
    text: string
    usedAppendedContext?: boolean
  }
  expect(frame.text).toBe('KEEP\n\nfirst after reopen')
  expect(frame.usedAppendedContext).toBe(true)
})
