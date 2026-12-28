import { expect, test } from 'vitest'
import { withSessionStates } from '../../events/projection.js'
import { isEvent, type LogEntry, logEntrySchema } from '../../events/schema.js'
import { createLeftAtOpen } from '../left-at-open.js'

const sessionId = 'session-1'

const log = (
  ...entries: ({ type: LogEntry['type']; at: number } & Record<
    string,
    unknown
  >)[]
): LogEntry[] =>
  entries.map((fields, index) =>
    logEntrySchema.parse({
      formatVersion: 1,
      id: `entry-${index}`,
      sessionId,
      ...fields
    })
  )

const lastTurnOf = (entries: readonly LogEntry[]) => {
  const left = createLeftAtOpen()
  left.begin(sessionId)
  if (
    entries.some(
      entry =>
        entry.type === 'command' ||
        entry.type === 'message.handover' ||
        entry.type === 'message.held' ||
        entry.type === 'message.released'
    )
  ) {
    throw new Error('Expected public entries.')
  }
  withSessionStates(sessionId, entries.filter(isEvent), left.apply)
  left.seal(sessionId)
  return left.list()[0]?.lastTurn
}

test('the last turn is the newest one that ran', () => {
  const entries = log(
    { type: 'turn.started', turnId: 't1', at: 1 },
    {
      type: 'turn.completed',
      turnId: 't1',
      outcome: 'failed',
      error: 'cut off',
      cutOffAt: 3,
      at: 900
    },
    { type: 'turn.started', turnId: 't2', at: 1000 },
    { type: 'turn.completed', turnId: 't2', outcome: 'completed', at: 1001 }
  )
  expect(lastTurnOf(entries.slice(0, 2))).toEqual({
    startedAt: 1,
    endedAt: 900,
    cutOffAt: 3
  })
  expect(lastTurnOf(entries)).toEqual({
    startedAt: 1000,
    endedAt: 1001,
    cutOffAt: null
  })
})

test('a turn a crash caught before it opened started with its message', () => {
  const entries = log(
    { type: 'message.user', text: 'go', steer: false, at: 5 },
    // Opened and ended by the next opening.
    { type: 'turn.started', turnId: 't1', at: 900 },
    {
      type: 'turn.completed',
      turnId: 't1',
      outcome: 'failed',
      error: 'cut off',
      cutOffAt: 5,
      at: 901
    }
  )
  expect(lastTurnOf(entries)).toEqual({
    startedAt: 5,
    endedAt: 901,
    cutOffAt: 5
  })
})

test('a session whose turn is still running is not listed', () => {
  const entries = log(
    { type: 'turn.started', turnId: 't1', at: 1 },
    {
      type: 'turn.completed',
      turnId: 't1',
      outcome: 'failed',
      error: 'cut off',
      cutOffAt: 2,
      at: 3
    },
    { type: 'turn.started', turnId: 't2', at: 4 }
  )
  expect(lastTurnOf(entries)).toBeUndefined()
})

test('a message the harness took from elsewhere, inside its vendor turn, leaves the last turn listed', () => {
  const entries = log(
    {
      type: 'turn.started',
      turnId: 't1',
      startedBy: { kind: 'vendor' },
      at: 10
    },
    {
      type: 'message.user',
      turnId: 't1',
      text: 'queued by another client',
      steer: false,
      sentBy: { kind: 'vendor', clientId: 'c1' },
      at: 11
    },
    { type: 'turn.completed', turnId: 't1', outcome: 'completed', at: 20 }
  )
  expect(lastTurnOf(entries)).toEqual({
    startedAt: 10,
    endedAt: 20,
    cutOffAt: null
  })
})
