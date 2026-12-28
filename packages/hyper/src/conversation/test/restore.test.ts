import { expect, test } from 'vitest'
import { TurnId } from '../../events/turn-id.js'
import { planRestore } from '../restore.js'
import { TurnIndex } from '../turn-index.js'
import {
  entry,
  lateSteerBoundary,
  reassignedLateSteer,
  turns
} from './history-fixture.js'

test('restore cuts the late steer that became the second turn message', () => {
  const history = reassignedLateSteer()
  const index = TurnIndex.build(history)
  expect(index.turns[1]?.you).toBe('e50')
  const plan = planRestore(
    { sessionId: 'session-1', at: { turnId: TurnId.nth(2) } },
    history,
    'binding'
  )
  expect(plan.handoff).not.toContain('late steer')
  expect(plan.discardedEventIds).toContain('e50')
})

test('restore at a steer-started third turn retains the second turn answer', () => {
  const plan = planRestore(
    { sessionId: 'session-1', at: { turnId: TurnId.nth(3) } },
    lateSteerBoundary(),
    'binding'
  )
  expect(plan.handoff).toContain('answer 2')
  expect(plan.handoff).not.toContain('next turn steer')
  expect(plan.discardedEventIds).not.toContain('e12')
  expect(plan.discardedEventIds).toContain('e50')
})

test('restore at T1 keeps no turns and stages no handoff', () => {
  const history = turns(['First prompt', 'Second prompt', 'Third prompt'])
  expect(
    planRestore(
      { sessionId: 'session-1', at: { turnId: TurnId.nth(1) } },
      history,
      'binding'
    )
  ).toMatchObject({
    pivotTurn: 'T1',
    keptTurnIds: [],
    discardedTurnIds: ['T1', 'T2', 'T3'],
    restoredMessageText: 'First prompt',
    handoff: null
  })
})

test('restore cuts before either id of the selected user message', () => {
  const history = turns(['Keep me', 'Revert from me', 'Drop me too'])
  const result = planRestore(
    { sessionId: 'session-1', at: { messageId: 'message-2' } },
    history,
    'binding'
  )
  expect(result).toMatchObject({
    pivotTurn: 'T2',
    keptTurnIds: ['T1'],
    discardedTurnIds: ['T2', 'T3'],
    discardedEventIds: expect.arrayContaining(['e10', 'e20']),
    restoredMessageText: 'Revert from me',
    keptLastItem: { turn: { id: 'T1', bindingId: 'binding' } }
  })
  expect(result.handoff).toContain('Keep me')
  expect(result.handoff).toBe(
    '[Turns]\nT1 user: Keep me\n   agent: answer 1\n[End of the earlier conversation. The next message follows.]'
  )
  expect(result.handoff).not.toContain('Revert from me')
  expect(
    planRestore(
      { sessionId: 'session-1', at: { messageId: 'e10' } },
      history,
      'binding'
    )
  ).toEqual(result)
  expect(history).toHaveLength(12)
})

test('restore carries the complete kept conversation and cuts later messages', () => {
  const history = turns(['Original', 'Discarded'])
  history.splice(
    2,
    0,
    entry('e40', {
      type: 'approval.requested',
      turnId: 'vendor-1',
      approvalId: 'a',
      subject: { kind: 'other', title: 'delete the build' },
      choices: []
    }),
    entry('e41', {
      type: 'message.user',
      turnId: 'vendor-1',
      text: 'only the cache',
      steer: true
    }),
    entry('e42', {
      type: 'approval.resolved',
      turnId: 'vendor-1',
      approvalId: 'a',
      outcome: 'approved',
      choiceId: 'yes'
    })
  )
  const plan = planRestore(
    { sessionId: 'session-1', at: { turnId: TurnId.nth(2) } },
    history,
    'binding'
  )
  expect(plan.handoff).not.toContain('delete the build')
  expect(plan.handoff).toContain('only the cache')
  expect(plan.handoff).not.toContain('"outcome":"approved"')
})
