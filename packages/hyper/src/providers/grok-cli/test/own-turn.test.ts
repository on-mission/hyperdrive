import { expect, test } from 'vitest'
import type { SessionId, SessionSettings } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })

const entry = (
  seq: number,
  dir: 'in' | 'out',
  value: unknown
): RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const context = (item: RecordEntry): FoldContext => ({
  incarnation,
  startByte: 0,
  anchorAt: byteOffset => ({
    incarnation,
    connection,
    dir: item.kind === 'bytes' ? item.dir : 'note',
    seq: item.stamp.seq,
    byteOffset
  })
})

type GrokFold = typeof provider.agent.fold
type GrokState = ReturnType<GrokFold['initial']>['state']

const apply = (state: GrokState, item: RecordEntry) =>
  provider.agent.fold.apply(state, item, context(item))

const events = (out: readonly FoldOutput<Body>[]) =>
  out.flatMap(output =>
    output.type === 'event' || output.type === 'final' ? [output] : []
  )

const ready = (settings: SessionSettings = {}) => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings,
    tools: { tools: [], hash: '' }
  })
  state = apply(
    state,
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'initialize',
      method: 'initialize',
      params: { _meta: { hyperOwnTurns: true } }
    })
  ).state
  state = apply(
    state,
    entry(1, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  ).state
  state = apply(
    state,
    entry(2, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: { cwd: '/work', mcpServers: [] }
    })
  ).state
  return state
}

const opened = (
  settings: SessionSettings = {},
  result: Record<string, unknown> = { sessionId: 'vendor-1' }
) =>
  apply(
    ready(settings),
    entry(2, 'in', { jsonrpc: '2.0', id: 'session', result })
  )

const queue = (seq: number, prompt: string, sessionId = 'vendor-1') =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: { sessionId, runningPromptId: prompt }
  })

const update = (seq: number, body: unknown, prompt?: string) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      ...(prompt === undefined ? {} : { _meta: { promptId: prompt } }),
      update: body
    }
  })

const textChunk = (seq: number, prompt: string, text: string) =>
  update(
    seq,
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text }
    },
    prompt
  )

const completed = (seq: number, prompt: string, stopReason = 'end_turn') =>
  update(
    seq,
    { sessionUpdate: 'turn_completed', stop_reason: stopReason },
    prompt
  )

const marker = 'copperotter'
const fallbackId = 'interject-fallback-1'

const actNowPrompt = (seq: number, commandId: string) =>
  entry(seq, 'out', {
    jsonrpc: '2.0',
    id: `command/${commandId}/0`,
    method: 'session/prompt',
    params: {}
  })

const promptResult = (
  seq: number,
  commandId: string,
  stopReason = 'end_turn'
) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    id: `command/${commandId}/0`,
    result: { stopReason }
  })

const interjectOut = (seq: number, commandId: string, text: string) =>
  entry(seq, 'out', {
    jsonrpc: '2.0',
    id: `command/${commandId}/0`,
    method: '_x.ai/interject',
    params: { sessionId: 'vendor-1', text }
  })

const queuedIn = (seq: number, commandId: string) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    id: `command/${commandId}/0`,
    result: { status: 'queued' }
  })

const interjection = (seq: number, text: string) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: '_x.ai/session/interjection',
    params: { sessionId: 'vendor-1', text }
  })

const fallbackQueue = (seq: number, prompt: string, spoken: string) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: 'vendor-1',
      runningPromptId: prompt,
      runningText: spoken,
      runningKind: 'prompt'
    }
  })

/**
 * Act-now turn c1 has its own completion, then each message is queued.
 * One notice follows. The fallback queue arrives while c1 is still open,
 * which is the order Grok uses. That prompt is Grok's own turn.
 */
const queuedLate = (commandIds: string[]) => {
  let state = apply(opened().state, actNowPrompt(3, 'c1')).state
  state = apply(state, completed(4, 'prompt-c1')).state
  let seq = 5
  for (const commandId of commandIds) {
    state = apply(state, interjectOut(seq, commandId, marker)).state
    seq += 1
    state = apply(state, queuedIn(seq, commandId)).state
    seq += 1
  }
  state = apply(state, interjection(seq, marker)).state
  seq += 1
  const announced = apply(state, fallbackQueue(seq, fallbackId, marker))
  return { state: announced.state, out: announced.out, seq: seq + 1 }
}

test('a act-now prompt waits, and the vendor end stays unsettled', () => {
  let state = apply(opened().state, queue(3, 'own-1')).state
  state = apply(state, textChunk(4, 'own-1', 'Working')).state
  const waiting = apply(
    state,
    entry(5, 'out', {
      jsonrpc: '2.0',
      id: 'command/act-now/0',
      method: 'session/prompt',
      params: {}
    })
  )
  expect(waiting.out.filter(item => item.type === 'turn-started')).toEqual([])
  expect(waiting.state.turn?.id).toBe('own-1')
  expect(waiting.state.deferred?.commandId).toBe('act-now')
  const early = apply(
    waiting.state,
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 'command/act-now/0',
      result: { stopReason: 'end_turn' }
    })
  )
  expect(events(early.out).map(item => item.event)).toEqual([])
  expect(early.state.turn?.id).toBe('own-1')
  expect(early.state.deferred?.commandId).toBe('act-now')
  const done = apply(early.state, completed(7, 'own-1'))
  expect(events(done.out).map(item => item.event)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'turn.completed',
        turnId: 'own-1',
        outcome: 'completed'
      }),
      expect.objectContaining({ type: 'turn.started', turnId: 'act-now' }),
      expect.objectContaining({
        type: 'turn.completed',
        turnId: 'act-now',
        outcome: 'completed'
      })
    ])
  )
  expect(done.out).toContainEqual({
    type: 'turn-started',
    turnId: 'act-now',
    commandId: 'act-now'
  })
  expect(done.out).toContainEqual({
    type: 'turn-ended',
    turnId: 'own-1',
    settled: false
  })
  expect(done.state.turn).toBeNull()
  expect(done.state.deferred).toBeNull()
})

test('a saved body with no mark keeps the older reading', () => {
  expect(provider.agent.takeoverVersion).toBe(2)
  expect(provider.agent.turnEnd.bodyVersion).toBe(1)
  const old = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body: {
      sessionId: 'vendor-1',
      endedTurnId: 'c1',
      socket: { decoders: {}, calls: {} }
    }
  })
  expect(old.out).toEqual([])
  expect(old.state.ownTurns).toBe(false)
  const quiet = apply(old.state, queue(3, 'own-1'))
  expect(quiet.out.filter(item => item.type === 'turn-started')).toEqual([])
  expect(quiet.state.turn).toBeNull()
  const started = apply(opened().state, queue(3, 'own-1'))
  const done = apply(started.state, completed(4, 'own-1'))
  const boundary = done.out.find(item => item.type === 'turn-ended')
  if (boundary?.type !== 'turn-ended' || !boundary.settled)
    throw new Error('missing settled turn')
  expect(boundary.body).toMatchObject({ ownTurns: true })
  expect(boundary.body).not.toHaveProperty('vendor')
  expect(boundary.body).not.toHaveProperty('deferred')
  const continued = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body: boundary.body
  })
  expect(continued.state.ownTurns).toBe(true)
  const same = apply(continued.state, queue(5, 'own-1'))
  expect(same.out.filter(item => item.type === 'turn-started')).toEqual([])
  const later = apply(same.state, queue(6, 'own-2'))
  expect(later.out).toContainEqual({ type: 'turn-started', turnId: 'own-2' })
})

test('a fallback prompt opens as its own turn once the earlier one ends', () => {
  const late = queuedLate(['s1'])
  expect(late.out.filter(item => item.type === 'turn-started')).toEqual([])
  expect(late.state.turn?.id).toBe('c1')
  expect(late.state.steers).toEqual({})
  const hidden = apply(late.state, textChunk(late.seq, fallbackId, 'copper'))
  expect(events(hidden.out)).toEqual([])
  expect(hidden.state.turn?.id).toBe('c1')
  const openedTurn = apply(hidden.state, promptResult(late.seq + 1, 'c1'))
  expect(events(openedTurn.out).map(item => item.event)).toContainEqual(
    expect.objectContaining({
      type: 'text.delta',
      turnId: fallbackId,
      text: 'copper'
    })
  )
  expect(openedTurn.state.turn?.id).toBe(fallbackId)
  expect(openedTurn.state.turn?.vendor).toBe(true)
  expect(openedTurn.out).toContainEqual({
    type: 'turn-started',
    turnId: fallbackId
  })
  expect(openedTurn.out).not.toContainEqual(
    expect.objectContaining({
      type: 'turn-started',
      commandId: expect.anything()
    })
  )
  expect(openedTurn.out).toContainEqual({
    type: 'turn-ended',
    turnId: 'c1',
    settled: false
  })
  expect(
    events(openedTurn.out)
      .map(item => item.event)
      .find(item => item.type === 'turn.started')
  ).toEqual({
    type: 'turn.started',
    turnId: fallbackId,
    startedBy: { kind: 'vendor' }
  })
  const repeat = apply(
    openedTurn.state,
    fallbackQueue(late.seq + 2, fallbackId, marker)
  )
  expect(repeat.out.filter(item => item.type === 'turn-started')).toEqual([])
  expect(repeat.state.turn?.id).toBe(fallbackId)
  const waiting = apply(repeat.state, actNowPrompt(late.seq + 3, 'next'))
  expect(waiting.out.filter(item => item.type === 'turn-started')).toEqual([])
  expect(waiting.state.deferred?.commandId).toBe('next')
  expect(waiting.state.turn?.id).toBe(fallbackId)
  const ignored = apply(waiting.state, promptResult(late.seq + 4, 'next'))
  expect(events(ignored.out)).toEqual([])
  expect(ignored.state.turn?.id).toBe(fallbackId)
  expect(ignored.state.deferred?.commandId).toBe('next')
  const spoken = apply(
    ignored.state,
    textChunk(late.seq + 5, fallbackId, 'otter')
  )
  expect(events(spoken.out).map(item => item.event)).toContainEqual(
    expect.objectContaining({
      type: 'text.delta',
      turnId: fallbackId,
      text: 'otter'
    })
  )
  const done = apply(spoken.state, completed(late.seq + 6, fallbackId))
  expect(events(done.out).map(item => item.event)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'text.completed',
        turnId: fallbackId,
        text: 'copperotter'
      }),
      expect.objectContaining({
        type: 'turn.completed',
        turnId: fallbackId,
        outcome: 'completed'
      }),
      expect.objectContaining({ type: 'turn.started', turnId: 'next' })
    ])
  )
  expect(done.out).toContainEqual({
    type: 'turn-started',
    turnId: 'next',
    commandId: 'next'
  })
  expect(done.out).toContainEqual({
    type: 'turn-ended',
    turnId: fallbackId,
    settled: false
  })
  expect(events(done.out).map(item => item.event)).toContainEqual(
    expect.objectContaining({
      type: 'turn.completed',
      turnId: 'next',
      outcome: 'completed'
    })
  )
  expect(done.state.turn).toBeNull()
  expect(done.state.deferred).toBeNull()
})
