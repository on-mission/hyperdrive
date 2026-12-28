import { expect, test } from 'vitest'
import {
  advanceHistoryState,
  initialHistoryState,
  makeEntry
} from '../projection.js'

const raw = (id: string, frame: object) =>
  makeEntry('s', { type: 'raw', issue: 'unreadable approval body', frame }, id)

test('a raw non-blocking approval closes when its resolution omits blocking', () => {
  const head = initialHistoryState('s')
  advanceHistoryState(head, 's', [
    raw('req', {
      type: 'approval.requested',
      approvalId: 'trust',
      blocking: false
    })
  ])
  expect(head.state.record.state).toBe('idle')
  expect(head.state.record.openApprovalIds).toEqual([])
  expect(head.state.record.openNonBlockingApprovalIds).toEqual(['trust'])
  advanceHistoryState(head, 's', [
    raw('res', { type: 'approval.resolved', approvalId: 'trust' })
  ])
  expect(head.state.record.openNonBlockingApprovalIds ?? []).toEqual([])
  expect(head.state.record.openApprovalIds).toEqual([])
  expect(head.state.record.state).toBe('idle')
})

test('a raw blocking approval still waits, and its resolution clears it', () => {
  const head = initialHistoryState('s')
  advanceHistoryState(head, 's', [
    raw('req', { type: 'approval.requested', approvalId: 'a-1' })
  ])
  expect(head.state.record.state).toBe('waiting')
  expect(head.state.record.openApprovalIds).toEqual(['a-1'])
  advanceHistoryState(head, 's', [
    raw('res', { type: 'approval.resolved', approvalId: 'a-1' })
  ])
  expect(head.state.record.openApprovalIds).toEqual([])
  expect(head.state.record.state).toBe('idle')
})
