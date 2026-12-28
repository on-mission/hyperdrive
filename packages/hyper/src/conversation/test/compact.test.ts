import { setTimeout as delay } from 'node:timers/promises'
import { expect, test } from 'vitest'
import type { LogEntry } from '../../events/schema.js'
import type { JsonValue, ProviderId, SessionId } from '../../events/values.js'
import type {
  HistoryEntry,
  SessionDefinition
} from '../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { compact } from '../compact.js'
import { entry } from './history-fixture.js'

type Host = Parameters<typeof compact>[0]

const sessionId = 'session-1' as SessionId
const incarnation = 'source' as Incarnation
const definition: SessionDefinition = {
  sessionId,
  providerId: 'fake' as ProviderId,
  incarnation,
  settings: {},
  declaredTools: { hash: 'none', tools: [] },
  bodyVersion: 1
}

/** A host that already wrote the compact command `once` in an earlier call. */
const hostAfterFirstCall = (events: LogEntry[]) => {
  const state = { sends: 0 }
  const history = (): HistoryEntry<JsonValue>[] => [
    {
      type: 'batch',
      cursor: { entry: 1, eventIndex: null },
      incarnation,
      definition,
      resume: undefined,
      batch: {
        savedSeq: 1,
        activeTurnId: null,
        display: events.map(event => ({
          type: 'event',
          key: event.id as SourceKey,
          event
        })),
        raw: [],
        ends: [],
        resume: undefined
      }
    }
  ]
  const host = {
    send: async () => {
      state.sends++
      return { delivery: 'written' }
    },
    readCommand: async () => ({
      entry: {
        id: 'once',
        command: { type: 'compact' },
        owningTurnId: null,
        writes: [],
        result: { delivery: 'written' }
      }
    }),
    readHistory: () => ({
      entries: history(),
      historyRevision: events.length,
      definition,
      resume: undefined
    }),
    sessionSnapshot: () => ({
      definition,
      expected: { historyRevision: events.length },
      agentGone: false
    })
  } as unknown as Host
  return { host, state }
}

const repeat = (host: Host) =>
  compact(host, { sessionId, id: 'once' }, () => false)

const confirmed = entry('e1', {
  type: 'turn.confirmed',
  turnId: 'vendor-1',
  commandId: 'once',
  evidence: null
})
const started = entry('e2', { type: 'turn.started', turnId: 'vendor-1' })

test('a repeat of a compact that ended without compacting returns its result and sends nothing', async () => {
  const events = [confirmed, started]
  const { host, state } = hostAfterFirstCall(events)
  const waiting = repeat(host)
  // The first request's turn is still open: the repeat waits for it.
  await delay(150)
  events.push(
    entry('e3', {
      type: 'turn.completed',
      turnId: 'vendor-1',
      outcome: 'failed',
      error: 'Not enough messages to compact.'
    })
  )
  const result = {
    outcome: 'failed',
    attemptId: null,
    turnId: 'vendor-1',
    message: 'Not enough messages to compact.'
  }
  expect(await waiting).toEqual(result)
  expect(await repeat(host)).toEqual(result)
  expect(state.sends).toBe(0)
})

test('a repeat of a compact the harness refused throws the same refusal and sends nothing', async () => {
  const { host, state } = hostAfterFirstCall([
    entry('e1', {
      type: 'compaction.started',
      turnId: null,
      attemptId: 'attempt-1',
      commandId: 'once'
    }),
    entry('e2', {
      type: 'compaction.finished',
      turnId: null,
      attemptId: 'attempt-1',
      outcome: 'failed',
      message: 'The agent already has an active run.',
      commandId: 'once',
      refusal: 'turn-running'
    })
  ])
  await expect(repeat(host)).rejects.toMatchObject({
    kind: 'invalid-request',
    refusal: 'turn-running',
    message: 'The agent already has an active run.'
  })
  expect(state.sends).toBe(0)
})

test('a compaction that joined a running turn resolves at its end, while that turn goes on', async () => {
  // Another turn runs; the compaction's events name it, not the command.
  const { host, state } = hostAfterFirstCall([
    entry('e1', { type: 'turn.started', turnId: 'running-1' }),
    entry('e2', {
      type: 'compaction.started',
      turnId: 'running-1',
      attemptId: 'attempt-1',
      commandId: 'once',
      trigger: 'manual'
    }),
    entry('e3', {
      type: 'compaction.finished',
      turnId: 'running-1',
      attemptId: 'attempt-1',
      outcome: 'completed',
      message: null,
      commandId: 'once',
      trigger: 'manual'
    })
  ])
  // It resolves although running-1 has not ended.
  expect(await repeat(host)).toMatchObject({
    outcome: 'completed',
    turnId: 'running-1',
    message: null
  })
  expect(state.sends).toBe(0)
})
