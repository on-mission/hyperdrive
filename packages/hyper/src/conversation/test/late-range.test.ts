import { expect, test } from 'vitest'
import { TurnId } from '../../events/turn-id.js'
import { withPages } from '../../test/paged-history.js'
import { readConversation } from '../index.js'
import {
  entry,
  lateDecision,
  lateSteerBoundary,
  reassignedLateSteer
} from './history-fixture.js'
import { formatSliceForPrompt, planSummary } from './plan-summary.js'

test('a reassigned late steer starts its own turn range', async () => {
  const definition = {
    incarnation: 'binding',
    providerId: 'fake',
    settings: { model: 'm' }
  }
  const entries = reassignedLateSteer().map((change, i) => ({
    type: 'change',
    cursor: { entry: i + 1, eventIndex: null },
    incarnation: 'binding',
    definition,
    change
  }))
  const host = withPages({
    readHistory: () => ({
      definition,
      entries,
      historyRevision: entries.length
    })
  }) as never
  const result = await readConversation(host, {
    sessionId: 'session-1',
    fromTurn: TurnId.nth(2),
    toTurn: TurnId.nth(2)
  })
  expect(result.items.map(item => item.id)).toEqual(['e50', 'e12'])
})

test('a late decision summarized before the next turn is cut by its own id', async () => {
  const history = lateDecision()
  const decision = history.splice(
    history.findIndex(item => item.id === 'e41'),
    1
  )[0]
  if (decision === undefined) throw new Error('Missing decision')
  history.splice(
    history.findIndex(item => item.id === 'e10'),
    0,
    decision
  )
  const up = planSummary(
    { sessionId: 'session-1', direction: 'up', at: { turnId: TurnId.nth(2) } },
    history,
    'binding'
  )
  expect(formatSliceForPrompt(up.slice)).toContain('"outcome":"approved"')
  expect(up.collapsedEventIds).toContain('e41')
  history.push(
    entry('e99', {
      type: 'session.compacted',
      compactionId: 'first',
      direction: 'up',
      pivotTurn: 'T2',
      collapsedTurns: up.slice.collapsedTurns,
      collapsedTurnIds: up.slice.collapsedTurnIds,
      collapsedEventIds: up.collapsedEventIds,
      summary: 'summary',
      composedText: 'summary',
      handoff: 'summary',
      userMessages: up.userMessages,
      filesChanged: [],
      transcriptPath: null,
      fromBindingId: 'binding',
      toBindingId: 'next',
      nativePrefix: false
    })
  )
  const definition = {
    incarnation: 'binding',
    providerId: 'fake',
    settings: { model: 'm' }
  }
  const entries = history.map((change, i) => ({
    type: 'change',
    cursor: { entry: i + 1, eventIndex: null },
    incarnation: 'binding',
    definition,
    change
  }))
  const host = withPages({
    readHistory: () => ({
      definition,
      entries,
      historyRevision: entries.length
    })
  }) as never
  const result = await readConversation(host, { sessionId: 'session-1' })
  expect(result.items.some(item => item.id === 'e41')).toBe(false)
})

test('turn ranges partition the complete conversation without repeating items', async () => {
  const history = lateSteerBoundary()
  history.unshift(
    entry('e70', { type: 'message.user', text: 'before', steer: false })
  )
  history.splice(
    history.findIndex(e => e.id === 'e02'),
    0,
    entry('e71', {
      type: 'approval.requested',
      turnId: 'vendor-1',
      approvalId: 'a',
      subject: { kind: 'other', title: 'permission' },
      choices: []
    })
  )
  history.splice(
    history.findIndex(e => e.id === 'e11') + 1,
    0,
    entry('e72', {
      type: 'approval.resolved',
      turnId: 'vendor-1',
      approvalId: 'a',
      outcome: 'withdrawn'
    })
  )
  history.splice(
    history.findIndex(e => e.id === 'e21'),
    0,
    entry('e73', { type: 'message.user', text: 'between', steer: false })
  )
  history.push(
    entry('e74', { type: 'message.user', text: 'after', steer: false })
  )
  history.push(
    entry('e75', {
      type: 'session.compacted',
      compactionId: 'c',
      direction: 'up',
      pivotTurn: 'T2',
      handoff: 'summary',
      userMessages: [],
      filesChanged: [],
      transcriptPath: null,
      fromBindingId: 'binding',
      nativePrefix: false,
      toBindingId: 'binding',
      summary: 'summary',
      composedText: 'summary',
      collapsedTurnIds: ['T1'],
      collapsedTurns: { from: 'T1', to: 'T1' },
      collapsedEventIds: []
    })
  )
  const definition = {
    incarnation: 'binding',
    providerId: 'fake',
    settings: { model: 'm' }
  }
  const entries = history.map((change, i) => ({
    type: 'change',
    cursor: { entry: i + 1, eventIndex: null },
    incarnation: 'binding',
    definition,
    change
  }))
  const host = withPages({
    readHistory: () => ({
      definition,
      entries,
      historyRevision: entries.length
    })
  }) as never
  const full = await readConversation(host, { sessionId: 'session-1' })
  const ids = full.items.map(item => item.id)
  const ranges = await Promise.all(
    full.turns.map(turn =>
      readConversation(host, {
        sessionId: 'session-1',
        fromTurn: turn.id,
        toTurn: turn.id
      })
    )
  )
  const selected = ranges.flatMap(range => range.items.map(item => item.id))
  expect(selected.toSorted()).toEqual(ids.toSorted())
  for (const range of ranges)
    expect(range.items.map(item => item.id)).toEqual(
      ids.filter(id => range.items.some(item => item.id === id))
    )
  for (let i = 1; i < full.turns.length; i++) {
    const previous = full.turns[i - 1]
    const next = full.turns[i]
    if (previous === undefined || next === undefined)
      throw new Error('Missing turn')
    const left = await readConversation(host, {
      sessionId: 'session-1',
      toTurn: previous.id
    })
    const right = await readConversation(host, {
      sessionId: 'session-1',
      fromTurn: next.id
    })
    expect(
      [...left.items, ...right.items].map(item => item.id).toSorted()
    ).toEqual(ids.toSorted())
  }
})
