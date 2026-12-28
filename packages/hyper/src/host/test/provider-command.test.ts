import { expect, test } from 'vitest'
import type { RequestId } from '../../keeper/record.js'
import { providerCommandOf } from '../provider-command.js'

const prompt = { type: 'prompt', text: '/compact' } as const

test('a driver that never asked for the handoff as an item still gets it, joined in front of the text', () => {
  expect(providerCommandOf(prompt, 'Earlier conversation')).toEqual({
    type: 'prompt',
    text: 'Earlier conversation\n\n/compact'
  })
  expect(
    providerCommandOf({ type: 'prompt', text: '' }, 'Earlier conversation')
  ).toEqual({ type: 'prompt', text: 'Earlier conversation' })
})

test('a driver that declares handoffAsItem gets the handoff beside the unchanged text', () => {
  expect(providerCommandOf(prompt, 'Earlier conversation', true)).toEqual({
    type: 'prompt',
    context: 'Earlier conversation',
    text: '/compact'
  })
  expect(providerCommandOf(prompt, undefined, true)).toEqual(prompt)
})

const batch = {
  type: 'prompt-batch',
  messages: [
    { messageId: 'one', text: 'first' },
    { messageId: 'two', text: 'second' }
  ]
} as const

test('a batch joins the handoff into its first message unless the driver takes it as an item', () => {
  expect(providerCommandOf(batch, 'Earlier conversation')).toEqual({
    type: 'prompt-batch',
    messages: [
      { messageId: 'one', text: 'Earlier conversation\n\nfirst' },
      { messageId: 'two', text: 'second' }
    ]
  })
  expect(providerCommandOf(batch, 'Earlier conversation', true)).toEqual({
    ...batch,
    context: 'Earlier conversation'
  })
})

test('metadata stays out of prompt and answer commands', () => {
  expect(
    providerCommandOf({
      type: 'prompt',
      text: 'status',
      metadata: { a: 1 },
      kind: 'system'
    })
  ).toEqual({ type: 'prompt', text: 'status', kind: 'system' })
  expect(
    providerCommandOf({
      type: 'answer',
      request: 'request' as RequestId,
      answer: 'yes',
      metadata: { a: 1 }
    })
  ).toEqual({ type: 'answer', request: 'request', answer: 'yes' })
})
