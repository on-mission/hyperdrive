import { expect, test } from 'vitest'
import { type LogEntry, logEntrySchema } from '../../events/schema.js'
import {
  applyQueueEntry,
  emptyMessageQueue,
  initialObservedQueue,
  type MessageQueue,
  nextDelivery,
  observeQueueEntry,
  reopenedQueue
} from '../message-queue.js'

const message = {
  messageId: 'message-1',
  text: 'status',
  handover: { state: 'none' }
} as const

const idle = {
  state: 'idle',
  pendingQuestionId: null,
  openApprovalIds: [],
  activeTurnId: null
} as const

const working = { ...idle, state: 'working', activeTurnId: 'turn-1' } as const

const waiting = (change: Partial<MessageQueue> = {}): MessageQueue => ({
  ...emptyMessageQueue,
  queued: [message],
  ...change
})

const missedBy = (turnId: string | null): MessageQueue =>
  waiting({ queued: [{ ...message, handover: { state: 'missed', turnId } }] })

test.each([
  ['nothing waits', emptyMessageQueue, idle, false, 'wait'],
  ['the session is idle', waiting(), idle, false, 'start'],
  [
    'the session failed',
    waiting(),
    { ...idle, state: 'failed' },
    false,
    'start'
  ],
  ['a turn is running', waiting(), working, false, 'wait'],
  [
    'an approval is open',
    waiting(),
    { ...working, state: 'waiting', openApprovalIds: ['approval-1'] },
    false,
    'wait'
  ],
  [
    'a question is open',
    waiting(),
    { ...working, state: 'waiting', pendingQuestionId: 'question-1' },
    false,
    'wait'
  ],
  ['an act-now send is in flight', waiting(), idle, true, 'wait'],
  ['a Stop ended the turn', waiting({ stopped: true }), idle, false, 'wait'],
  ['the folder was reopened', waiting({ parked: true }), idle, false, 'wait'],
  [
    'it is already handed over',
    waiting({ queued: [{ ...message, handover: { state: 'handed-over' } }] }),
    idle,
    false,
    'wait'
  ],
  ['the running turn missed it', missedBy('turn-1'), working, false, 'wait'],
  ['an earlier turn missed it', missedBy('turn-0'), working, false, 'wait'],
  ['the turn that missed it ended', missedBy('turn-1'), idle, false, 'start']
] as const)('when %s (%#)', (_when, queue, record, actNowSending, expected) => {
  expect(nextDelivery(queue, record, actNowSending).kind).toBe(expected)
})

const entry = (fields: object): LogEntry =>
  logEntrySchema.parse({
    formatVersion: 1,
    id: 'entry',
    sessionId: 'session',
    at: 1,
    ...fields
  })

const queued = entry({
  type: 'message.queued',
  messageId: 'message-1',
  text: 'status'
})
const held = entry({ type: 'message.held' })
const released = entry({ type: 'message.released' })
const send = (commandId: string, queue = false): LogEntry =>
  entry({
    type: 'command',
    commandId,
    state: 'intent',
    command: 'send',
    text: 'go on',
    queue
  })
const settled = (commandId: string, result?: string): LogEntry =>
  entry({
    type: 'command',
    commandId,
    state: 'settled',
    command: 'send',
    ...(result === undefined ? { outcome: 'failed' } : { result })
  })

/** What an idle session does with the queue these entries describe. */
const decide = (...entries: LogEntry[]): string =>
  nextDelivery(entries.reduce(applyQueueEntry, emptyMessageQueue), idle, false)
    .kind

test.each([
  ['nothing since', [], 'wait'],
  [
    'the act-now message, taken as a new turn',
    [send('a'), settled('a', 'started')],
    'start'
  ],
  [
    'the act-now message, taken into a turn',
    [send('a'), settled('a', 'steered')],
    'start'
  ],
  ['the act-now message, refused', [send('a'), settled('a')], 'wait'],
  ["an agent's message", [send('a', true), settled('a', 'queued')], 'wait']
] as const)('a Stop hold after %s: %s', (_since, entries, expected) => {
  expect(decide(queued, held, ...entries)).toBe(expected)
})

test('an act-now message sent before the Stop does not end its hold', () => {
  expect(decide(queued, send('a'), held, settled('a', 'steered'))).toBe('wait')
})

test('message.released clears both stopped and parked holds', () => {
  const stoppedQueue = [queued, held].reduce(applyQueueEntry, emptyMessageQueue)
  expect(nextDelivery(stoppedQueue, idle, false).kind).toBe('wait')
  const afterStoppedRelease = applyQueueEntry(stoppedQueue, released)
  expect(afterStoppedRelease.stopped).toBe(false)
  expect(afterStoppedRelease.parked).toBe(false)
  expect(nextDelivery(afterStoppedRelease, idle, false).kind).toBe('start')

  const parkedQueue = reopenedQueue(
    [queued].reduce(applyQueueEntry, emptyMessageQueue)
  )
  expect(parkedQueue.parked).toBe(true)
  expect(nextDelivery(parkedQueue, idle, false).kind).toBe('wait')
  const afterParkedRelease = applyQueueEntry(parkedQueue, released)
  expect(afterParkedRelease.parked).toBe(false)
  expect(nextDelivery(afterParkedRelease, idle, false).kind).toBe('start')
})

test('an in-flight stop holds nextDelivery even when the queue is not stopped', () => {
  const queue = applyQueueEntry(emptyMessageQueue, queued)
  expect(nextDelivery(queue, working, false, true).kind).toBe('wait')
  expect(nextDelivery(queue, working, false, false).kind).toBe('wait')
})

test('an older unknown delivery remains eligible for a late echo after 100 newer unknowns', () => {
  const recorded: LogEntry[] = []
  for (let index = 0; index <= 100; index++) {
    recorded.push(
      entry({
        type: 'message.resolved',
        messageId: `unknown-${index}`,
        outcome: 'unknown',
        reason: 'Delivery is unknown.'
      })
    )
  }
  const reopened = initialObservedQueue()
  for (const item of recorded) observeQueueEntry(reopened, item)
  expect(reopened.queue.unknown).toHaveLength(101)
  observeQueueEntry(
    reopened,
    entry({
      type: 'message.user',
      messageId: 'unknown-0',
      text: 'status',
      steer: true
    })
  )
  expect(reopened.echoes.has('unknown-0')).toBe(true)
})

test('a fork marker clears the copied queue, holds and pending echoes', () => {
  const observed = initialObservedQueue()
  observeQueueEntry(observed, queued)
  observeQueueEntry(observed, held)
  observed.echoes.add('message-1')
  observeQueueEntry(
    observed,
    entry({
      type: 'message.resolved',
      messageId: 'unknown',
      outcome: 'unknown',
      reason: 'Delivery is unknown.'
    })
  )
  observeQueueEntry(
    observed,
    entry({
      type: 'session.forked',
      from: {
        sessionId: 'parent',
        bindingId: 'binding',
        throughTurn: null,
        ephemeral: false
      }
    })
  )
  expect(observed.queue).toEqual(emptyMessageQueue)
  expect(observed.echoes.size).toBe(0)
})
