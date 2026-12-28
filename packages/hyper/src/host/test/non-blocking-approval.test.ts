import { expect, test } from 'vitest'
import { logEntrySchema } from '../../events/schema.js'
import { applySessionState, type SessionState } from '../session-state.js'

const base: SessionState = {
  sessionId: 's',
  activeTurnId: null,
  pendingQuestionId: null,
  openApprovalIds: [],
  state: 'idle',
  since: 0
}

let next = 0
const entry = (body: Record<string, unknown>) => {
  next += 1
  const parsed = logEntrySchema.parse({
    formatVersion: 1,
    id: `e${next}`,
    sessionId: 's',
    at: 1,
    ...body
  })
  return parsed as Parameters<typeof applySessionState>[1]
}

const asked = (approvalId: string, blocking?: false) =>
  entry({
    type: 'approval.requested',
    approvalId,
    subject:
      blocking === false
        ? { kind: 'folder-trust', folder: '/work', gates: ['skills'] }
        : { kind: 'command', command: 'rm x' },
    choices: [],
    ...(blocking === false ? { blocking } : {})
  })

test('a non-blocking approval does not make the session wait and outlives turns', () => {
  let record = applySessionState(base, asked('trust-1', false))
  expect(record.state).toBe('idle')
  expect(record.openApprovalIds).toEqual([])
  expect(record.openNonBlockingApprovalIds).toEqual(['trust-1'])
  record = applySessionState(
    record,
    entry({ type: 'turn.started', turnId: 't1' })
  )
  expect(record.state).toBe('working')
  record = applySessionState(
    record,
    entry({ type: 'turn.completed', turnId: 't1', outcome: 'completed' })
  )
  expect(record.state).toBe('idle')
  expect(record.openNonBlockingApprovalIds).toEqual(['trust-1'])
  record = applySessionState(
    record,
    entry({
      type: 'approval.resolved',
      approvalId: 'trust-1',
      outcome: 'declined',
      choiceId: 'decline'
    })
  )
  expect(record.openNonBlockingApprovalIds).toEqual([])
  expect(record.state).toBe('idle')
})

test('an ordinary approval still makes the session wait and closes at a turn boundary', () => {
  let record = applySessionState(
    { ...base, activeTurnId: 't1', state: 'working' },
    asked('a-1')
  )
  expect(record.state).toBe('waiting')
  expect(record.openApprovalIds).toEqual(['a-1'])
  expect(record.openNonBlockingApprovalIds ?? []).toEqual([])
  record = applySessionState(
    record,
    entry({ type: 'turn.completed', turnId: 't1', outcome: 'completed' })
  )
  expect(record.openApprovalIds).toEqual([])
})
