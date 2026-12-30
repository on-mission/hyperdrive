import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'goal-frames-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
function entry(
  dir: 'in' | 'out',
  frame: unknown,
  seq: number
): [RecordEntry, FoldContext] {
  return [
    {
      kind: 'bytes',
      dir,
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
        dir,
        seq,
        byteOffset
      })
    }
  ]
}

// Shapes of live Codex 0.177.4 frames.
const goal = (status: string, tokensUsed: number) => ({
  threadId: 'thread',
  objective: 'Reply OK.',
  status,
  tokenBudget: 20000,
  tokensUsed,
  timeUsedSeconds: 3,
  createdAt: 1,
  updatedAt: 2
})

test("Codex's goal frames: the call's answer, each report as one event, a refusal in Codex's words", () => {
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
  const frames: ['in' | 'out', unknown][] = [
    [
      'out',
      {
        id: 'command/set/0',
        method: 'thread/goal/set',
        params: { threadId: 'thread', objective: 'Reply OK.', origin: 'user' }
      }
    ],
    ['in', { id: 'command/set/0', result: { goal: goal('active', 0) } }],
    [
      'in',
      {
        method: 'thread/goal/updated',
        params: { threadId: 'thread', turnId: null, goal: goal('active', 0) }
      }
    ],
    [
      'in',
      {
        method: 'thread/goal/updated',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          goal: goal('budgetLimited', 20664)
        }
      }
    ],
    [
      'in',
      {
        method: 'thread/goal/updated',
        params: { threadId: 'other', turnId: null, goal: goal('active', 0) }
      }
    ],
    [
      'out',
      {
        id: 'command/clear/0',
        method: 'thread/goal/clear',
        params: { threadId: 'thread', origin: 'user' }
      }
    ],
    ['in', { id: 'command/clear/0', result: { cleared: true } }],
    ['in', { method: 'thread/goal/cleared', params: { threadId: 'thread' } }],
    [
      'out',
      {
        id: 'command/again/0',
        method: 'thread/goal/set',
        params: { threadId: 'thread', status: 'paused', origin: 'user' }
      }
    ],
    [
      'in',
      {
        id: 'command/again/0',
        error: { code: -32600, message: 'thread has no goal' }
      }
    ]
  ]
  const out = frames.flatMap(([dir, frame], seq) => {
    const [e, c] = entry(dir, frame, seq)
    return provider.agent.fold.apply(state, e, c).out
  })
  const results = out.filter(item => item.type === 'goal-result')
  expect(results.map(item => item.commandId)).toEqual(['set', 'clear', 'again'])
  expect(results[0]?.result).toEqual({
    goal: {
      objective: 'Reply OK.',
      status: 'active',
      vendorStatus: 'active',
      tokenBudget: 20000,
      tokensUsed: 0,
      secondsUsed: 3,
      raw: goal('active', 0)
    },
    turnId: null
  })
  expect(results[1]?.result).toEqual({ goal: null, turnId: null })
  expect(results[2]?.result).toMatchObject({
    refused: { message: 'thread has no goal', provider: 'codex' }
  })
  const events = out
    .filter(item => item.type === 'event')
    .map(item => item.event)
  expect(events).toMatchObject([
    {
      type: 'goal.updated',
      turnId: null,
      goal: { status: 'active', vendorStatus: 'active' }
    },
    {
      type: 'goal.updated',
      turnId: 'turn',
      goal: { status: 'halted', vendorStatus: 'budgetLimited' }
    },
    { type: 'goal.cleared' }
  ])
  expect(events).toHaveLength(3)
})
