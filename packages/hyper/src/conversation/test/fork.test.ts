import { expect, test, vi } from 'vitest'
import { TurnId } from '../../events/turn-id.js'
import type {
  HistoryVersion,
  ProviderId,
  SessionId
} from '../../events/values.js'
import { unchangedSince } from '../../host/change/unchanged.js'
import type { CreateSessionInput } from '../../host/session-store.js'
import type { Incarnation } from '../../keeper/record.js'
import { forkSession, planFork } from '../fork.js'
import { turns } from './history-fixture.js'

const source = {
  log: turns(['First', 'Second', 'Third']),
  initialBindingId: 'binding',
  bindingId: 'binding',
  vendorSessionId: 'parent',
  running: false,
  supportsLatest: true,
  supportsThroughTurn: true
}
const input = { sessionId: 'session-1', throughTurn: TurnId.nth(2) }

test('fork through a turn uses the persisted runtime ID and exact completed event', () => {
  expect(planFork(input, source)).toEqual({
    point: { kind: 'through-turn', turnId: 'vendor-2' },
    throughEventId: 'e13'
  })
  expect(planFork({ sessionId: 'session-1' }, source)).toEqual({
    point: { kind: 'latest' },
    throughEventId: null
  })
})

test('fork refuses running turns and other bindings before vendor work', () => {
  expect(() => planFork(input, { ...source, running: true })).toThrow(
    'A running turn cannot be forked.'
  )
  expect(() => planFork(input, { ...source, bindingId: 'another' })).toThrow(
    'That turn belongs to another provider binding.'
  )
})

test('unseeded latest and warm through-turn forks use the head without a history snapshot', async () => {
  const parent = 'parent' as SessionId
  const incarnation = 'initial' as Incarnation
  const definition = {
    sessionId: parent,
    providerId: 'fake' as ProviderId,
    incarnation,
    settings: {},
    declaredTools: { hash: 'empty', tools: [] },

    bodyVersion: 1
  }
  const resume = { vendorSessionId: 'original' }
  const sessionSnapshot = () => ({
    definition,
    resume,
    resumeStatus: 'confirmed' as const,
    expected: { incarnation, historyRevision: 1 },
    historyTail: { incarnation, position: 1, entry: 1 },
    idle: true,
    agentGone: false,
    activeTurnId: null,
    openRequests: 0,
    start: undefined,
    forkedFrom: undefined,
    since: undefined,
    pastVendorSessionIds: [],
    hasUserMessages: false,
    summary: {}
  })
  const historySnapshot = vi.fn(() => {
    throw new Error('The warm fork must not construct a history snapshot.')
  })
  const version = 'source-version' as HistoryVersion
  const turn = TurnId.nth(2)
  const cutHost = {
    sessionSnapshot,
    forkHead: () => ({
      tail: { incarnation, position: 1, entry: 1 },
      epoch: 'source-epoch',
      bindingId: incarnation,
      version
    }),
    historySnapshot,
    boundedForkHistory: () => undefined,
    readForkIndexRow: (_id: SessionId, row: number) =>
      row === 0
        ? { epoch: 'source-epoch', version, row: 1, offset: 0, turns: 3 }
        : {
            id: turn,
            bindingId: incarnation,
            vendorTurnId: 'vendor-2',
            completed: 'e13',
            cursor: { entry: 1, eventIndex: 7 }
          },
    createSession: vi.fn(
      async ({ sessionId }: CreateSessionInput) => sessionId!
    )
  }
  await forkSession(cutHost, { sessionId: parent })
  await forkSession(cutHost, { sessionId: parent, throughTurn: turn })
  expect(historySnapshot).not.toHaveBeenCalled()
  expect(
    cutHost.createSession.mock.calls.map(([request]) =>
      request.start?.kind === 'fork' ? request.start.point : undefined
    )
  ).toEqual([{ kind: 'latest' }, { kind: 'through-turn', turnId: 'vendor-2' }])
})

test('an unseeded fork fences a rewrite or a wide append before reading history', () => {
  const incarnation = 'source' as Incarnation
  const sessionId = 'parent' as SessionId
  const never = () => {
    throw new Error('Unexpected source history read.')
  }
  const head = {
    epoch: 'source-epoch',
    tail: { incarnation, position: 10, entry: 10 },
    version: '1' as HistoryVersion
  }
  const history = {
    sequenceHead: () => head,
    boundedForkSuffix: never,
    epoch: never,
    read: never
  }
  const request = {
    history,
    sessionId,
    incarnation,
    expected: {
      incarnation,
      epoch: 'source-epoch',
      historyRevision: 10,
      bounded: true as const
    }
  }
  expect(unchangedSince(request)).toBe(true)
  head.epoch = 'rewritten'
  expect(unchangedSince(request)).toBe(false)
  head.epoch = 'source-epoch'
  head.tail.entry += 65
  expect(unchangedSince(request)).toBe(false)
})
