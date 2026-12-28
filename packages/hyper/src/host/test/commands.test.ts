import { expect, test } from 'vitest'
import type { RequestId } from '../../keeper/record.js'
import { CommandInbox } from '../commands.js'

test('only interrupts and answers pass a waiting prompt; model and tool changes stay behind it', async () => {
  const inbox = new CommandInbox()
  const prompt = inbox.send('prompt', { type: 'prompt', text: 'hello' })
  void prompt.catch(() => undefined)
  const first = inbox.take(1)
  if (first === undefined) throw new Error('Missing prompt')
  inbox.waitForAgent(first, 1)
  const model = inbox.send('model', {
    type: 'set-model',
    settings: { model: 'next' }
  })
  const tools = inbox.send('tools', {
    type: 'set-host-tools',
    tools: { hash: 'changed', tools: [] }
  })
  const stop = inbox.send('stop', { type: 'interrupt', reason: 'stop' })
  const answer = inbox.send('answer', {
    type: 'answer',
    request: 'request' as RequestId,
    answer: 'yes'
  })
  void model.catch(() => undefined)
  void tools.catch(() => undefined)
  void stop.catch(() => undefined)
  void answer.catch(() => undefined)
  expect(inbox.take(1)?.id).toBe('stop')
  expect(inbox.take(1)?.id).toBe('answer')
  expect(inbox.take(1)).toBeUndefined()
  expect(inbox.take(2)?.id).toBe('prompt')
  inbox.releaseAgentWait(first)
  expect(inbox.take(2)?.id).toBe('model')
  expect(inbox.take(2)?.id).toBe('tools')
  inbox.close()
})
