import { expect, test } from 'vitest'
import type { LogEntry } from '../../events/schema.js'
import { TurnIndex } from '../turn-index.js'
import { lateDecision, reassignedLateSteer } from './history-fixture.js'

test('reassigned late messages use their current turn for a turn cut', () => {
  const marker = event({
    type: 'session.compacted',
    id: 'summary',
    toBindingId: 'next',
    summary: 'summary',
    composedText: 'summary',
    collapsedTurnIds: ['T2'],
    collapsedEventIds: []
  })
  const history = reassignedLateSteer()
  const before = TurnIndex.build(history)
  expect(before.items.find(({ item }) => item.id === 'e50')?.late).toBe(false)
  expect(
    TurnIndex.build([...history, marker]).items.some(
      ({ item }) => item.id === 'e50'
    )
  ).toBe(false)
})

test('a late item survives a turn cut but not an explicit event cut', () => {
  const history = lateDecision()
  const marker = {
    type: 'session.compacted',
    id: 'summary',
    toBindingId: 'next',
    summary: 'summary',
    composedText: 'summary',
    collapsedTurnIds: ['T1']
  }
  const byTurn = TurnIndex.build([
    ...history,
    event({ ...marker, collapsedEventIds: [] })
  ])
  expect(byTurn.items.some(({ item }) => item.id === 'e41')).toBe(true)
  const byId = TurnIndex.build([
    ...history,
    event({ ...marker, collapsedEventIds: ['e41'] })
  ])
  expect(byId.items.some(({ item }) => item.id === 'e41')).toBe(false)
})

const event = (fields: object): LogEntry =>
  ({
    id: 'unused',
    sessionId: 'session',
    formatVersion: 1,
    at: 1,
    ...fields
  }) as LogEntry

test('a delivered message that started an earlier turn cannot start another', () => {
  const index = TurnIndex.build([
    event({
      type: 'message.user',
      id: 'old',
      messageId: 'old-id',
      text: 'fix the bug'
    }),
    event({ type: 'turn.started', id: 'first', turnId: 'one' }),
    event({
      type: 'turn.completed',
      id: 'end',
      turnId: 'one',
      outcome: 'completed'
    }),
    event({ type: 'turn.started', id: 'second', turnId: 'two' }),
    event({
      type: 'message.resolved',
      id: 'delivered',
      messageId: 'old-id',
      outcome: 'delivered'
    })
  ])
  expect(index.turns.map(turn => turn.you)).toEqual(['old', null])
  expect(index.items.find(({ item }) => item.id === 'old')?.item.turnId).toBe(
    'T1'
  )
})

test.each([
  'active',
  'idle',
  'newer'
] as const)('a delivered steer is attributed correctly when delivery is %s', delivery => {
  const history = [
    event({
      type: 'message.user',
      id: 'first-message',
      messageId: 'first-id',
      text: 'first'
    }),
    event({ type: 'turn.started', id: 'first', turnId: 'one' }),
    event({
      type: 'message.user',
      id: 'steer',
      messageId: 'steer-id',
      text: 'steer',
      steer: true,
      turnId: 'one'
    }),
    event({
      type: 'turn.completed',
      id: 'end',
      turnId: 'one',
      outcome: 'completed'
    })
  ]
  const start = event({ type: 'turn.started', id: 'second', turnId: 'two' })
  const delivered = event({
    type: 'message.resolved',
    id: 'delivered',
    messageId: 'steer-id',
    outcome: 'delivered'
  })
  if (delivery === 'active') history.push(start, delivered)
  else {
    if (delivery === 'newer')
      history.push(
        event({
          type: 'message.user',
          id: 'newer',
          messageId: 'newer-id',
          text: 'newer'
        })
      )
    history.push(delivered, start)
  }
  const index = TurnIndex.build(history)
  expect(index.turns[0]?.you).toBe('first-message')
  expect(index.turns[1]?.you).toBe(delivery === 'newer' ? 'newer' : 'steer')
  expect(index.items.find(({ item }) => item.id === 'steer')?.item.turnId).toBe(
    delivery === 'newer' ? 'T1' : 'T2'
  )
})

test('does not assign an unknown vendor turn to a different active turn', () => {
  const index = TurnIndex.build([
    event({ type: 'turn.started', id: 'start', turnId: 'active' }),
    event({
      type: 'text.completed',
      id: 'other',
      turnId: 'different',
      text: 'other turn'
    })
  ])
  expect(index.items[0]?.item.turnId).toBeNull()
})

test('indexes a late steer where it was saved and links the eventual turn', () => {
  const index = TurnIndex.build([
    event({
      type: 'message.resolved',
      id: 'resolution',
      messageId: 'sent',
      outcome: 'delivered'
    }),
    event({
      type: 'message.user',
      id: 'user',
      messageId: 'sent',
      text: 'later',
      steer: true,
      turnId: 'vendor-next'
    }),
    event({ type: 'turn.started', id: 'start', turnId: 'vendor-next' }),
    event({
      type: 'text.completed',
      id: 'answer',
      turnId: 'vendor-next',
      text: 'reply'
    })
  ])
  expect(index.turns[0]?.you).toBe('user')
  expect(index.items.map(({ item, position }) => ({ item, position }))).toEqual(
    [
      {
        position: 1,
        item: {
          id: 'user',
          turnId: 'T1',
          kind: 'message',
          text: 'later'
        }
      },
      {
        position: 3,
        item: { id: 'answer', turnId: 'T1', kind: 'answer', text: 'reply' }
      }
    ]
  )
})

test('records automatic closure without inventing an answer', () => {
  const index = TurnIndex.build([
    event({
      type: 'approval.requested',
      id: 'approval',
      approvalId: 'a',
      subject: { kind: 'other', title: 'permission' },
      choices: []
    }),
    event({
      type: 'approval.resolved',
      id: 'result',
      approvalId: 'a',
      outcome: 'withdrawn'
    })
  ])
  expect(index.items.at(-1)?.item).toEqual({
    id: 'result',
    turnId: null,
    kind: 'decision',
    of: 'approval',
    outcome: 'withdrawn'
  })
})

test.each([
  ['failed', 'withdrawn', undefined],
  ['unknown', 'unknown', { response: { allow: true } }]
] as const)('a %s approval submission is attributed only when delivery remains possible', (outcome, resolution, submitted) => {
  const index = TurnIndex.build([
    event({
      type: 'approval.requested',
      id: 'request',
      approvalId: 'a',
      subject: { kind: 'other', title: 'permission' },
      choices: []
    }),
    event({
      type: 'command',
      id: 'intent',
      state: 'intent',
      command: 'approve',
      commandId: 'c',
      approvalId: 'a',
      response: { allow: true }
    }),
    event({
      type: 'command',
      id: 'settled',
      state: 'settled',
      command: 'approve',
      commandId: 'c',
      outcome
    }),
    event({
      type: 'approval.resolved',
      id: 'closed',
      approvalId: 'a',
      outcome: resolution,
      ...(resolution === 'unknown' ? { responseGiven: true } : {})
    })
  ])
  expect(index.items.at(-1)?.item).toEqual({
    id: 'closed',
    turnId: null,
    kind: 'decision',
    of: 'request',
    outcome: resolution,
    ...(submitted === undefined ? {} : { submitted })
  })
})

test('keeps messages and answers of every role', () => {
  const entries: LogEntry[] = []
  for (const [index, kind] of [
    [1, 'system'],
    [2, 'assistant'],
    [3, undefined]
  ] as const) {
    entries.push(
      event({
        type: 'message.user',
        id: `message-${index}`,
        text: `text-${index}`,
        steer: false,
        ...(kind === undefined ? {} : { kind })
      }),
      event({
        type: 'turn.started',
        id: `start-${index}`,
        turnId: `turn-${index}`
      }),
      event({
        type: 'session.handoff',
        id: `handoff-${index}`,
        turnStartedId: `start-${index}`,
        switchEntryId: `switch-${index}`
      }),
      event({
        type: 'text.completed',
        id: `answer-${index}`,
        turnId: `turn-${index}`,
        text: `reply-${index}`
      }),
      event({
        type: 'turn.completed',
        id: `end-${index}`,
        turnId: `turn-${index}`,
        outcome: 'completed'
      })
    )
  }
  expect(TurnIndex.build(entries).items.map(({ item }) => item.id)).toEqual([
    'message-1',
    'answer-1',
    'message-2',
    'answer-2',
    'message-3',
    'answer-3'
  ])
})

test('attributes repeated vendor turn IDs to their own bindings', () => {
  const index = TurnIndex.build(
    [
      event({
        type: 'message.user',
        id: 'first-message',
        text: 'first',
        steer: false
      }),
      event({ type: 'turn.started', id: 'first-start', turnId: 'same' }),
      event({
        type: 'text.completed',
        id: 'first-answer',
        turnId: 'same',
        text: 'first reply'
      }),
      event({
        type: 'turn.completed',
        id: 'first-end',
        turnId: 'same',
        outcome: 'completed'
      }),
      event({
        type: 'session.switched',
        id: 'switch',
        to: { bindingId: 'second-binding' }
      }),
      event({
        type: 'message.user',
        id: 'second-message',
        text: 'second',
        steer: false
      }),
      event({ type: 'turn.started', id: 'second-start', turnId: 'same' }),
      event({
        type: 'text.completed',
        id: 'second-answer',
        turnId: 'same',
        text: 'second reply'
      })
    ],
    'first-binding'
  )
  expect(index.items.map(({ item }) => [item.id, item.turnId])).toEqual([
    ['first-message', 'T1'],
    ['first-answer', 'T1'],
    ['second-message', 'T2'],
    ['second-answer', 'T2']
  ])
})

test('a message item keeps the consumer metadata and a non-user role as given', () => {
  const metadata = { sender: { kind: 'agent', id: 'peer' }, nested: [1, null] }
  const index = TurnIndex.build([
    event({
      type: 'message.user',
      id: 'tagged',
      text: 'status',
      steer: false,
      metadata,
      kind: 'system'
    }),
    event({ type: 'turn.started', id: 'start', turnId: 'only' })
  ])
  expect(index.items.map(({ item }) => item)).toContainEqual(
    expect.objectContaining({
      id: 'tagged',
      kind: 'message',
      metadata,
      messageKind: 'system'
    })
  )
})
