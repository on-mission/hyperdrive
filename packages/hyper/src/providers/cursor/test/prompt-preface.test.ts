import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('prompt encode joins context and the composed text', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {
      model: 'grok-4.7',
      appendSystemPrompt: 'APPEND'
    },
    tools: { hash: '', tools: [] }
  }).state
  state.opened = true
  const encoded = bundle.agent.driver.encode(
    state,
    {
      type: 'prompt',
      text: 'PREFACE\n\nQUESTION'
    },
    'turn-1'
  )
  expect(encoded).not.toMatchObject({ refused: expect.anything() })
  if (!Array.isArray(encoded)) throw new Error('expected prompt bytes')
  const frame = JSON.parse(Buffer.from(encoded[0]!.bytes).toString('utf8')) as {
    text?: string
  }
  expect(frame.text).toBe('APPEND\n\nPREFACE\n\nQUESTION')
})
