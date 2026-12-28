import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry,
  RequestId
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/**
 * The last answer is a note, then the prompt that carries it. A host replaced
 * between the two must still send the prompt once, close the question once,
 * and finish the turn.
 */

const incarnation = 'question-gap' as Incarnation
const connection = 'stdio#0' as ConnectionId
type Step =
  | { kind: 'in' | 'out'; frame: unknown }
  | { kind: 'note'; record: unknown }

const fold = (
  provider: Provider<unknown, Body>,
  start: unknown,
  steps: readonly Step[],
  first = 0
) => {
  let state = start
  const out: FoldOutput<Body>[] = []
  steps.forEach((step, index) => {
    const seq = first + index
    const entry: RecordEntry =
      step.kind === 'note'
        ? ({
            kind: 'note',
            opId: `n/${seq}`,
            bytes: Buffer.from(JSON.stringify(step.record)),
            stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
          } as RecordEntry)
        : {
            kind: 'bytes',
            dir: step.kind,
            connection,
            opId: null,
            bytes: Buffer.from(`${JSON.stringify(step.frame)}\n`),
            stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
          }
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: entry.kind === 'note' ? 'note' : connection,
        dir:
          entry.kind === 'note'
            ? 'note'
            : step.kind === 'note'
              ? 'in'
              : step.kind,
        seq,
        byteOffset
      })
    }
    const next = provider.agent.fold.apply(state as never, entry, ctx)
    state = next.state
    out.push(...(next.out as FoldOutput<Body>[]))
  })
  return { state, out }
}

const record: Step[] = [
  {
    kind: 'in',
    frame: {
      jsonrpc: '2.0',
      id: 'initialize',
      result: { agentInfo: { version: '1.6.0' } }
    }
  },
  {
    kind: 'in',
    frame: { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }
  },
  {
    kind: 'in',
    frame: { jsonrpc: '2.0', id: 'session/set_model', result: {} }
  },
  {
    kind: 'out',
    frame: {
      jsonrpc: '2.0',
      id: 'command/one/0',
      method: 'session/prompt',
      params: {}
    }
  },
  {
    kind: 'in',
    frame: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'ask-1',
          name: 'ask_question',
          kind: 'other',
          status: 'in_progress',
          args: { questions: [{ question: 'Which color?', options: [] }] }
        }
      }
    }
  },
  {
    kind: 'in',
    frame: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ask-1',
          name: 'ask_question',
          status: 'pending',
          kind: 'other'
        }
      }
    }
  },
  {
    kind: 'in',
    frame: {
      jsonrpc: '2.0',
      id: 'command/one/0',
      result: { stopReason: 'end_turn' }
    }
  }
]

const reply = (text: string) => ({ answers: { '1': { text } }, text })

const started = () => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  const start = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: { model: 'gemini-4-carbon', settings: { effort: 'medium' } },
    tools: { tools: [], hash: '' }
  }).state
  return { provider, start }
}

test('a host replaced between the last answer and its prompt: the prompt goes out once, the question closes once, the turn finishes', () => {
  const { provider, start: start0 } = started()
  const fresh = () => JSON.parse(JSON.stringify(start0)) as unknown
  const held = fold(provider, fresh(), record)
  const requestId = held.out.find(item => item.type === 'request-opened')
    ?.request as RequestId
  const sent = provider.agent.driver.encode(
    held.state as never,
    { type: 'reply', request: requestId, reply: reply('red') },
    'ans'
  ) as readonly { note?: unknown; bytes?: Uint8Array }[]
  expect(sent).toHaveLength(2)
  const answerNote = sent[0]!.note
  const prompt = JSON.parse(Buffer.from(sent[1]!.bytes!).toString())
  // One ask, and one prompt carrying the answers' text.
  expect(held.out.find(item => item.type === 'request-opened')).toMatchObject({
    what: {
      kind: 'question',
      question: {
        questionId: requestId,
        questions: [
          {
            id: '1',
            text: 'Which color?',
            options: [],
            multiSelect: false,
            allowsText: true
          }
        ],
        request: { questions: [{ question: 'Which color?', options: [] }] }
      }
    }
  })
  expect(JSON.stringify(prompt.params)).toContain('"red"')
  // The note is recorded; the prompt is not yet written when the host goes away.
  const noted = fold(provider, fresh(), [
    ...record,
    {
      kind: 'note',
      record: { type: 'command-note', commandId: 'ans', note: answerNote }
    }
  ])
  expect(noted.out.filter(item => item.type === 'request-closed')).toHaveLength(
    0
  )
  // A second answer is refused while the prompt is owed.
  expect(
    provider.agent.driver.encode(
      noted.state as never,
      { type: 'reply', request: requestId, reply: reply('blue') },
      'ans2'
    )
  ).toMatchObject({ refused: { code: 'antigravity-answer-sent' } })
  // The replaced host replays from the start: the note, then the prompt once, then agy's reply.
  const replayed = fold(provider, fresh(), [
    ...record,
    {
      kind: 'note',
      record: { type: 'command-note', commandId: 'ans', note: answerNote }
    },
    { kind: 'out', frame: prompt },
    {
      kind: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'command/ans/0',
        result: { stopReason: 'end_turn' }
      }
    }
  ])
  expect(replayed.out.filter(item => item.type === 'request-closed')).toEqual([
    { type: 'request-closed', request: requestId, how: 'answered' }
  ])
  expect(
    replayed.out.filter(
      item =>
        item.type === 'event' &&
        (item.event as { type: string }).type === 'question.answered'
    )
  ).toHaveLength(1)
  expect(
    replayed.out.filter(
      item =>
        item.type === 'turn-ended' && (item as { settled: boolean }).settled
    )
  ).toHaveLength(1)
  expect(replayed.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        outcome: 'completed'
      })
    })
  )
})

test('a stop in the gap between the last answer and its prompt still ends the turn', () => {
  const { provider, start: start0 } = started()
  const fresh = () => JSON.parse(JSON.stringify(start0)) as unknown
  const held = fold(provider, fresh(), record)
  const requestId = held.out.find(item => item.type === 'request-opened')
    ?.request as RequestId
  const sent = provider.agent.driver.encode(
    held.state as never,
    { type: 'reply', request: requestId, reply: reply('red') },
    'ans'
  ) as readonly { note?: unknown }[]
  const gap = fold(provider, fresh(), [
    ...record,
    {
      kind: 'note',
      record: { type: 'command-note', commandId: 'ans', note: sent[0]!.note }
    },
    {
      kind: 'note',
      record: { type: 'interrupt-intent', commandId: 'stop', reason: 'stop' }
    }
  ])
  expect(
    gap.out.some(
      item =>
        item.type === 'request-closed' &&
        (item as { how: string }).how === 'cancelled'
    )
  ).toBe(true)
  expect(gap.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        outcome: 'stopped'
      })
    })
  )
})

test('a decline sends agy nothing, closes the ask declined, and ends the turn it held', () => {
  const { provider, start: start0 } = started()
  const fresh = () => JSON.parse(JSON.stringify(start0)) as unknown
  const held = fold(provider, fresh(), record)
  const requestId = held.out.find(item => item.type === 'request-opened')
    ?.request as RequestId
  const sent = provider.agent.driver.encode(
    held.state as never,
    { type: 'reply', request: requestId, reply: { declined: true } },
    'decline'
  )
  expect(sent).toEqual([
    { note: { type: 'antigravity-question-decline', request: requestId } }
  ])
  const declined = fold(provider, fresh(), [
    ...record,
    {
      kind: 'note',
      record: {
        type: 'command-note',
        commandId: 'decline',
        note: (sent as readonly { note: unknown }[])[0]!.note
      }
    }
  ])
  expect(declined.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'question.answered',
        questionId: requestId,
        outcome: 'declined',
        answers: {},
        text: ''
      })
    })
  )
  expect(declined.out.filter(item => item.type === 'request-closed')).toEqual([
    { type: 'request-closed', request: requestId, how: 'answered' }
  ])
  expect(declined.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        outcome: 'completed'
      })
    })
  )
})
