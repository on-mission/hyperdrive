import { expect, test } from 'vitest'
import { writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'plan-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
function entry(frame: unknown, seq: number): [RecordEntry, FoldContext] {
  return [
    {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, formatVersion: 1, wallMs: seq, monoMs: seq }
    },
    {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: 'in',
        seq,
        byteOffset
      })
    }
  ]
}
test('plan item deltas, completion and step updates replay with public plan identities', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: {} }
  })
  const frames = [
    {
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { type: 'plan', id: 'item', text: '' }
      }
    },
    {
      method: 'item/plan/delta',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        itemId: 'item',
        delta: 'Inspect'
      }
    },
    {
      method: 'item/plan/delta',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        itemId: 'item',
        delta: ' first.'
      }
    },
    {
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { type: 'plan', id: 'item', text: 'Inspect first.' }
      }
    },
    {
      method: 'turn/plan/updated',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        plan: [
          { step: 'Inspect', status: 'inProgress' },
          { step: 'Answer', status: 'pending' }
        ],
        explanation: 'Short plan'
      }
    }
  ]
  const events = frames
    .flatMap((frame, seq) => {
      const [e, c] = entry(frame, seq)
      return provider.agent.fold.apply(state, e, c).out
    })
    .filter(item => item.type === 'event')
  expect(events.map(item => item.event)).toMatchObject([
    {
      type: 'plan',
      state: 'snapshot',
      role: 'prose',
      planId: 'hyper:prose:root:session#item',
      text: 'Inspect',
      turnId: 'turn'
    },
    { type: 'plan', state: 'snapshot', role: 'prose', text: 'Inspect first.' },
    { type: 'plan', state: 'snapshot', role: 'prose', text: 'Inspect first.' },
    {
      type: 'plan',
      state: 'snapshot',
      role: 'steps',
      planId: 'hyper:steps:session',
      steps: [
        { text: 'Inspect', status: 'in_progress' },
        { text: 'Answer', status: 'pending' }
      ],
      explanation: 'Short plan'
    }
  ])
  for (const output of events)
    expect(
      writeEventSchema.safeParse({
        formatVersion: 1,
        id: 'event',
        sessionId: 'session',
        at: 1,
        ...output.event
      }).success
    ).toBe(true)
})
