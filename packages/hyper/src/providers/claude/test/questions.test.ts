import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor, RequestId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

const toolInput = {
  questions: [
    {
      question: 'What is your favorite fruit?',
      header: 'Fruit',
      options: [
        { label: 'Apple', description: 'Crisp' },
        { label: 'Banana', description: 'Soft', preview: 'A banana.' }
      ],
      multiSelect: false
    },
    {
      question: 'Which days are you free?',
      header: 'Free days',
      options: [
        { label: 'Monday' },
        { label: 'Tuesday' },
        { label: 'Wednesday' }
      ],
      multiSelect: true
    },
    { question: 'What is your preferred editor?', options: [] }
  ]
}

test('Claude: one AskUserQuestion is one ask; the answer goes back keyed by question text', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const input = {
    toolName: 'AskUserQuestion',
    toolInput,
    options: { toolUseID: 'tool-ask' }
  }
  keeper.inbound(
    `${JSON.stringify({ kind: 'callback', id: 'ask', name: 'permission', input })}\n`
  )
  const entry = keeper.record.at(-1)
  if (!entry) throw new Error('entry missing')
  const out = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  }).out
  const opened = out.filter(item => item.type === 'request-opened')
  expect(opened).toHaveLength(1)
  const [ask] = opened
  if (ask?.type !== 'request-opened') throw new Error('no ask')
  expect(ask.what).toMatchObject({
    kind: 'question',
    question: {
      type: 'question',
      questionId: ask.request,
      request: input,
      questions: [
        {
          id: '1',
          text: 'What is your favorite fruit?',
          header: 'Fruit',
          options: [
            { label: 'Apple', description: 'Crisp' },
            { label: 'Banana', description: 'Soft', preview: 'A banana.' }
          ],
          multiSelect: false,
          allowsText: true
        },
        {
          id: '2',
          header: 'Free days',
          options: [
            { label: 'Monday' },
            { label: 'Tuesday' },
            { label: 'Wednesday' }
          ],
          multiSelect: true,
          allowsText: true
        },
        { id: '3', options: [], multiSelect: false, allowsText: true }
      ]
    }
  })
  const encoded = bundle.agent.driver.encode(
    state,
    {
      type: 'reply',
      request: ask.request as RequestId,
      reply: {
        answers: {
          '1': { options: ['Banana'] },
          '2': { options: ['Monday', 'Wednesday'] },
          '3': { text: 'Helix' }
        },
        text: 'ignored by Claude'
      }
    },
    'answer-1'
  )
  if (!Array.isArray(encoded)) throw new Error('refused')
  const [write] = encoded
  if (write === undefined || 'note' in write) throw new Error('no write')
  expect(JSON.parse(Buffer.from(write.bytes).toString())).toMatchObject({
    kind: 'callback-result',
    id: 'ask',
    name: 'permission',
    result: {
      behavior: 'allow',
      updatedInput: {
        ...toolInput,
        answers: {
          'What is your favorite fruit?': 'Banana',
          'Which days are you free?': 'Monday, Wednesday',
          'What is your preferred editor?': 'Helix'
        }
      }
    }
  })
  // A decline denies the tool, as Claude's own client does.
  const declined = bundle.agent.driver.encode(
    state,
    {
      type: 'reply',
      request: ask.request as RequestId,
      reply: { declined: true }
    },
    'decline-1'
  )
  if (!Array.isArray(declined)) throw new Error('refused')
  const [denial] = declined
  if (denial === undefined || 'note' in denial) throw new Error('no write')
  expect(JSON.parse(Buffer.from(denial.bytes).toString())).toEqual({
    kind: 'callback-result',
    id: 'ask',
    name: 'permission',
    result: {
      behavior: 'deny',
      message: 'The user declined to answer these questions.'
    }
  })
})

test('Claude: a question with no text keeps the others at their positions', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const toolInput = {
    questions: [
      { question: '', options: [] },
      { question: 'B?', options: [] }
    ]
  }
  keeper.inbound(
    `${JSON.stringify({
      kind: 'callback',
      id: 'ask',
      name: 'permission',
      input: { toolName: 'AskUserQuestion', toolInput, options: {} }
    })}\n`
  )
  const entry = keeper.record.at(-1)
  if (!entry) throw new Error('entry missing')
  const out = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  }).out
  const ask = out.find(item => item.type === 'request-opened')
  if (ask?.type !== 'request-opened' || ask.what.kind !== 'question')
    throw new Error('no ask')
  expect(ask.what.question.questions.map(question => question.id)).toEqual([
    '2'
  ])
  const encoded = bundle.agent.driver.encode(
    state,
    {
      type: 'reply',
      request: ask.request as RequestId,
      reply: { answers: { '2': { text: 'x' } }, text: 'x' }
    },
    'answer'
  )
  if (!Array.isArray(encoded)) throw new Error('refused')
  const [write] = encoded
  if (write === undefined || 'note' in write) throw new Error('no write')
  expect(
    JSON.parse(Buffer.from(write.bytes).toString()).result.updatedInput.answers
  ).toEqual({ 'B?': 'x' })
})
