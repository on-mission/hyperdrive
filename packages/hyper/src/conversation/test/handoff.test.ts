import { expect, test } from 'vitest'
import { type LogEntry, logEntrySchema } from '../../events/schema.js'
import { Handoff } from '../handoff.js'

const entry = (id: string, body: Record<string, unknown>): LogEntry =>
  logEntrySchema.parse({
    formatVersion: 1,
    id,
    sessionId: 'session-1',
    at: Number(id.match(/\d+/u)?.[0] ?? 0),
    ...body
  })

const turns = (count: number): LogEntry[] =>
  Array.from({ length: count }, (_, index) => {
    const number = index + 1
    const base = number * 10
    const turnId = `vendor-${number}`
    return [
      entry(`e${base}`, {
        type: 'message.user',
        text: `question ${number}`,
        steer: false
      }),
      entry(`e${base + 1}`, { type: 'turn.started', turnId }),
      entry(`e${base + 2}`, {
        type: 'text.completed',
        turnId,
        text: `answer ${number}`
      }),
      entry(`e${base + 3}`, {
        type: 'turn.completed',
        turnId,
        outcome: 'completed'
      })
    ]
  }).flat()

test('a session.handoff line older code wrote with turnId reads as turnStartedId', () => {
  const legacy = entry('e900', {
    type: 'session.handoff',
    switchEntryId: 'e800',
    turnId: 'vendor-turn-7'
  })
  expect(legacy).toMatchObject({
    type: 'session.handoff',
    switchEntryId: 'e800',
    turnStartedId: 'vendor-turn-7'
  })
  expect(legacy).not.toHaveProperty('turnId')
  const current = entry('e901', {
    type: 'session.handoff',
    switchEntryId: 'e800',
    turnStartedId: 'e850',
    mode: 'delta'
  })
  expect(current).toMatchObject({ turnStartedId: 'e850', mode: 'delta' })
  expect(() =>
    entry('e902', { type: 'session.handoff', switchEntryId: 'e800' })
  ).toThrow()
})

test('a handoff is built through the last entry it depends on, not a later notice or state', () => {
  const log = turns(1)
  const last = log.at(-1)?.id
  const later = [
    ...log,
    entry('e990', { type: 'notice', message: 'Something happened.' }),
    entry('e991', { type: 'session.state', state: 'idle', since: 991 })
  ]
  expect(Handoff.through(later)).toBe(last)
  const queued = [
    ...later,
    entry('e992', {
      type: 'message.queued',
      messageId: 'm1',
      text: 'later work',
      from: { kind: 'system' }
    })
  ]
  expect(Handoff.through(queued)).toBe('e992')
})
