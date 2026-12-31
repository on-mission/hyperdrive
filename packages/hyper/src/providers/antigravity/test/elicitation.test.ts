import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/** agy's ask_question as an ACP form (recorded live, agy 1.6.4): asked, answered, declined. */

const incarnation = 'elicitation' as Incarnation
const connection = 'stdio#0' as ConnectionId

type Step = { dir: 'in' | 'out'; frame: unknown }

const entry = (
  dir: 'in' | 'out',
  frame: unknown,
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
})

const recorded = JSON.parse(
  readFileSync(
    new URL('./fixtures/elicitation-ask.json', import.meta.url),
    'utf8'
  )
) as Step[]
const askAt = recorded.findIndex(
  step => (step.frame as { method?: string }).method === 'elicitation/create'
)

/** A ready session, fed the recorded ask up to and including agy's form. */
const asked = () => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  const initial = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  let state = initial.state
  const outputs: FoldOutput<Body>[] = [...initial.out]
  let seq = 0
  const feed = (step: Step) => {
    const next = entry(step.dir, step.frame, seq)
    seq += 1
    const result = provider.agent.fold.apply(
      state as never,
      next.entry,
      next.ctx
    )
    state = result.state
    outputs.push(...(result.out as FoldOutput<Body>[]))
    return result.out as FoldOutput<Body>[]
  }
  feed({ dir: 'in', frame: { jsonrpc: '2.0', id: 'initialize', result: {} } })
  feed({
    dir: 'in',
    frame: { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }
  })
  for (const step of recorded.slice(0, askAt + 1)) feed(step)
  const opened = outputs.find(item => item.type === 'request-opened') as
    | Extract<FoldOutput<Body>, { type: 'request-opened' }>
    | undefined
  const reply = (command: unknown) => {
    const encoded = provider.agent.driver.encode(
      state as never,
      command as never,
      'answer'
    ) as readonly { bytes?: Uint8Array }[] | { refused: unknown }
    return encoded
  }
  return { provider, outputs, opened, feed, reply, state: () => state }
}

const sent = (encoded: unknown) => {
  const [action] = encoded as readonly { bytes: Uint8Array }[]
  return JSON.parse(Buffer.from(action!.bytes).toString())
}

test('Hyper asks agy for forms when it opens', () => {
  const { outputs } = asked()
  const init = outputs.find(
    item => item.type === 'send' && item.actionId === 'initialize'
  ) as { bytes: Uint8Array } | undefined
  expect(JSON.parse(Buffer.from(init!.bytes).toString()).params).toMatchObject({
    clientCapabilities: { elicitation: { form: {} } }
  })
})

test('agy’s form is a question with its own ids, options, multi-select and typed text', () => {
  const { opened } = asked()
  expect(opened?.what).toMatchObject({
    kind: 'question',
    origin: { turnId: 'ask' },
    question: {
      type: 'question',
      questions: [
        {
          id: 'q1',
          text: 'Which colors?',
          options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }],
          multiSelect: true,
          allowsText: true
        }
      ]
    }
  })
  const request = (
    opened?.what as unknown as { question: { request: { method: string } } }
  ).question.request
  expect(request.method).toBe('elicitation/create')
})

test('an answer goes back as the form’s values, and the turn goes on to agy’s reply', () => {
  const { opened, reply, feed, outputs } = asked()
  const answer = sent(
    reply({
      type: 'reply',
      request: opened!.request,
      reply: {
        answers: { q1: { options: ['Red', 'Green'] } },
        text: 'Red, Green'
      }
    })
  )
  expect(answer).toEqual({
    jsonrpc: '2.0',
    id: '3',
    result: { action: 'accept', content: { q1: ['1', '2'] } }
  })
  const closed = feed({ dir: 'out', frame: answer })
  expect(closed).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: {
        type: 'question.answered',
        questionId: opened!.request,
        turnId: 'ask'
      }
    })
  )
  expect(closed).toContainEqual({
    type: 'request-closed',
    request: opened!.request,
    how: 'answered'
  })
  for (const step of recorded.slice(askAt + 1)) feed(step)
  const events = outputs.flatMap(item =>
    item.type === 'event' || item.type === 'final' ? [item.event] : []
  )
  expect(events.at(-1)).toMatchObject({
    type: 'turn.completed',
    outcome: 'completed'
  })
  expect(events.find(event => event.type === 'text.completed')).toMatchObject({
    text: 'Red, Green'
  })
  // The form replaced the old way: no second question when the prompt ends.
  expect(outputs.filter(item => item.type === 'request-opened')).toHaveLength(1)
})

test('typed text goes in the question’s text field', () => {
  const { opened, reply } = asked()
  expect(
    sent(
      reply({
        type: 'reply',
        request: opened!.request,
        reply: {
          answers: { q1: { options: ['Blue'], text: 'teal' } },
          text: ''
        }
      })
    ).result
  ).toEqual({ action: 'accept', content: { q1: ['3'], q1_other: 'teal' } })
})

test('a decline is the form’s own decline', () => {
  const { opened, reply } = asked()
  expect(
    sent(
      reply({
        type: 'reply',
        request: opened!.request,
        reply: { declined: true }
      })
    ).result
  ).toEqual({ action: 'decline' })
})

test('an option the form does not have is refused, and nothing is sent', () => {
  const { opened, reply } = asked()
  expect(
    reply({
      type: 'reply',
      request: opened!.request,
      reply: { answers: { q1: { options: ['Purple'] } }, text: 'Purple' }
    })
  ).toEqual({
    refused: {
      code: 'antigravity-form-answer',
      message: 'Question "q1" has no option "Purple".'
    }
  })
})

test('options that share a label are told apart by position', () => {
  const { opened, reply, state } = asked()
  const form = (
    state() as {
      forms: Record<
        string,
        { questions: { options: { label: string; value: string }[] }[] }
      >
    }
  ).forms[opened!.request]!
  form.questions[0]!.options = [
    { label: 'Red', value: '1' },
    { label: 'Red', value: '2' },
    { label: 'Blue', value: '3' }
  ]
  expect(
    sent(
      reply({
        type: 'reply',
        request: opened!.request,
        reply: { answers: { q1: { options: ['Red', 'Red'] } }, text: '' }
      })
    ).result
  ).toEqual({ action: 'accept', content: { q1: ['1', '2'] } })
})

test('a form that is not from agy’s question tool is an approval, whatever its fields are named', () => {
  // An MCP server's own confirmation, sent while one of its tools runs.
  const form = (params: Record<string, unknown>) => {
    const { feed } = asked()
    return feed({
      dir: 'in',
      frame: {
        jsonrpc: '2.0',
        id: '9',
        method: 'elicitation/create',
        params: {
          sessionId: 'v1',
          mode: 'form',
          message: 'Please confirm.',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'May I drop the item?',
                oneOf: [
                  { const: 'yes', title: 'Yes' },
                  { const: 'no', title: 'No' }
                ]
              }
            }
          },
          ...params
        }
      }
    }).filter(item => item.type === 'request-opened')
  }
  for (const params of [{ toolCallId: 'call_drop_item' }, {}])
    expect(form(params)).toMatchObject([
      {
        what: {
          kind: 'approval',
          subject: {
            type: 'approval.requested',
            subject: { kind: 'other', title: 'elicitation/create' },
            choices: []
          }
        }
      }
    ])
})
