import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { opId } from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'compact-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
const open = () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: { folder: '/tmp', model: 'm' } }
  })
  let seq = 0
  const feed = (frame: unknown, dir: 'in' | 'out') => {
    seq++
    const entry: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const at = seq
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq: at,
        byteOffset
      })
    }
    return provider.agent.fold.apply(state, entry, ctx).out
  }
  const context = (at: number): FoldContext => ({
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq: at,
      byteOffset
    })
  })
  /** A note in the record, as the host writes it. */
  const record = (body: Record<string, unknown>) => {
    seq++
    return provider.agent.fold.apply(
      state,
      {
        kind: 'note',
        opId: `note-${seq}`,
        bytes: Buffer.from(JSON.stringify(body)),
        stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
      },
      context(seq)
    ).out
  }
  /** The note a command records before its request is written. */
  const note = (commandId: string, body: Record<string, unknown>) =>
    record({ type: 'command-note', commandId, note: body })
  /** A write that did not go through. */
  const lost = (id: string) => {
    seq++
    provider.agent.fold.apply(
      state,
      {
        kind: 'write-outcome',
        opId: id,
        attemptSeq: seq - 1,
        outcome: 'not-written',
        stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
      },
      context(seq)
    )
  }
  const encode = (
    command: Parameters<typeof provider.agent.driver.encode>[1]
  ) => provider.agent.driver.encode(state, command, 'next')
  return { provider, state, feed, note, record, lost, encode }
}

const prompt = { type: 'prompt', text: 'hello' } as const
const carryOn = {
  type: 'continue',
  turn: { turnId: 'earlier', outcome: 'interrupted' }
} as const
const turnRunning = { refused: { code: 'turn-running' } }

test('Codex is never asked to compact during a turn, which it would interrupt', () => {
  const { provider, state } = open()
  state.turn = 'running'
  expect(
    provider.agent.driver.encode(state, { type: 'compact' }, 'compact-1')
  ).toMatchObject({ refused: { code: 'turn-running' } })
})

test('the turn Codex starts after thread/compact/start is the compaction the command asked for', () => {
  const { provider, state, feed } = open()
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'compact' },
    'compact-1'
  )
  if (!Array.isArray(encoded)) throw new Error('compact refused')
  expect(encoded[0]).toEqual({ note: { type: 'codex-compact' } })
  const written = encoded[1]
  if (written === undefined || 'note' in written) throw new Error('no frame')
  const request = JSON.parse(Buffer.from(written.bytes).toString())
  expect(request).toEqual({
    id: 'command/compact-1/0',
    method: 'thread/compact/start',
    params: { threadId: 'thread' }
  })
  feed(request, 'out')
  feed({ id: 'command/compact-1/0', result: {} }, 'in')
  const started = feed(
    {
      method: 'turn/started',
      params: { threadId: 'thread', turn: { id: 'T' } }
    },
    'in'
  )
  expect(started).toContainEqual({
    type: 'turn-started',
    turnId: 'T',
    commandId: 'compact-1'
  })
  const turnStarted = started.find(
    item => item.type === 'event' && item.event.type === 'turn.started'
  )
  expect(
    turnStarted?.type === 'event' && turnStarted.event['startedBy']
  ).toBeUndefined()
  const item = { type: 'contextCompaction', id: 'item-1' }
  const events = [
    ...feed(
      {
        method: 'item/started',
        params: { threadId: 'thread', turnId: 'T', item }
      },
      'in'
    ),
    ...feed(
      {
        method: 'item/completed',
        params: { threadId: 'thread', turnId: 'T', item }
      },
      'in'
    )
  ].flatMap(out =>
    out.type === 'event' && String(out.event.type).startsWith('compaction.')
      ? [out.event]
      : []
  )
  const asked = { turnId: 'T', commandId: 'compact-1', trigger: 'manual' }
  expect(events).toMatchObject([
    { type: 'compaction.started', ...asked },
    { type: 'compaction.finished', outcome: 'completed', ...asked }
  ])
})

test('Codex is not asked to compact while a prompt or a continue awaits its turn', () => {
  const afterPrompt = open()
  afterPrompt.feed(
    { id: 'command/p1/0', method: 'turn/start', params: {} },
    'out'
  )
  expect(afterPrompt.encode({ type: 'compact' })).toMatchObject(turnRunning)

  const afterContinue = open()
  afterContinue.note('c1', { type: 'codex-continue', turnId: 'earlier' })
  expect(afterContinue.encode({ type: 'compact' })).toMatchObject(turnRunning)
})

test('a prompt waits until the compaction’s turn has ended', () => {
  const { note, encode, feed } = open()
  note('compact-1', { type: 'codex-compact' })
  const turn = (method: string) =>
    feed(
      {
        method,
        params: { threadId: 'thread', turn: { id: 'T', status: 'completed' } }
      },
      'in'
    )
  turn('turn/started')
  expect(encode(prompt)).toEqual({ wait: 'agent-ready' })
  turn('turn/completed')
  expect(Array.isArray(encode(prompt))).toBe(true)
})

test('while a compaction awaits its turn a prompt waits and a continue is refused', () => {
  const { note, encode, feed, lost, state } = open()
  note('compact-1', { type: 'codex-compact' })
  expect(encode(prompt)).toEqual({ wait: 'agent-ready' })
  expect(encode(carryOn)).toMatchObject(turnRunning)
  // A second compact would take the first's place.
  expect(encode({ type: 'compact' })).toMatchObject(turnRunning)
  // Codex refuses the compaction: nothing is awaited any more.
  feed({ id: 'command/compact-1/0', error: { message: 'no' } }, 'in')
  expect(state.compact).toBeNull()
  expect(Array.isArray(encode(prompt))).toBe(true)

  // The same when the request never reached Codex.
  const other = open()
  other.note('compact-2', { type: 'codex-compact' })
  other.lost(opId.command(incarnation, 'compact-2', 1))
  expect(Array.isArray(other.encode(prompt))).toBe(true)

  // And when Keeper refused the request's write outright.
  const refusedWrite = open()
  refusedWrite.note('compact-3', { type: 'codex-compact' })
  refusedWrite.record({
    type: 'command-write-refused',
    commandId: 'compact-3',
    action: 1,
    code: 'no-such-connection'
  })
  expect(Array.isArray(refusedWrite.encode(prompt))).toBe(true)
})

test('Stop with no turn gives up a compaction that has no turn yet, and a waiting prompt goes on', () => {
  const { note, record, encode } = open()
  note('compact-1', { type: 'codex-compact' })
  expect(encode(prompt)).toEqual({ wait: 'agent-ready' })
  const events = record({
    type: 'interrupt-intent',
    commandId: 'stop-1',
    reason: 'stop'
  }).flatMap(out => (out.type === 'event' ? [out.event] : []))
  expect(events).toMatchObject([
    { type: 'compaction.started', commandId: 'compact-1' },
    {
      type: 'compaction.finished',
      outcome: 'cancelled',
      commandId: 'compact-1',
      by: 'stop'
    }
  ])
  expect(Array.isArray(encode(prompt))).toBe(true)
})

test('a stop that cancels the prompt waiting behind a turnless compaction gives the compaction up', () => {
  const { note, record, encode } = open()
  note('compact-1', { type: 'codex-compact' })
  expect(encode(prompt)).toEqual({ wait: 'agent-ready' })
  const events = record({
    type: 'prompt-wait-cancelled',
    commandId: 'stop-1'
  }).flatMap(out => (out.type === 'event' ? [out.event] : []))
  expect(events).toMatchObject([
    { type: 'compaction.started', commandId: 'compact-1' },
    {
      type: 'compaction.finished',
      outcome: 'cancelled',
      commandId: 'compact-1',
      by: 'stop'
    }
  ])
  expect(Array.isArray(encode(prompt))).toBe(true)
})

// Codex 0.177.4, a compact() run on gpt-6-luna: the compaction item and the
// recomputed usage Codex sent on its turn, as captured (thread id shortened).
const capturedItem = {
  type: 'contextCompaction',
  id: '00000000-0000-4000-8000-000000000064'
}
const capturedTurn = '00000000-0000-4000-8000-000000000065'
const capturedUsage = {
  total: {
    totalTokens: 11921,
    inputTokens: 11916,
    cachedInputTokens: 11776,
    cacheWriteInputTokens: 0,
    outputTokens: 5,
    reasoningOutputTokens: 0
  },
  last: {
    totalTokens: 15712,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0
  },
  modelContextWindow: 258400
}
const compactionEvents = (out: ReturnType<ReturnType<typeof open>['feed']>) =>
  out.flatMap(item =>
    item.type === 'event' && String(item.event.type).startsWith('compaction.')
      ? [item.event]
      : []
  )

test("a compaction names the turn its item names, and Codex's recomputed context is tokensAfter", () => {
  const { feed } = open()
  feed(
    {
      method: 'turn/started',
      params: { threadId: 'thread', turn: { id: capturedTurn } }
    },
    'in'
  )
  const events = compactionEvents([
    ...feed(
      {
        method: 'item/started',
        params: { threadId: 'thread', turnId: capturedTurn, item: capturedItem }
      },
      'in'
    ),
    ...feed(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thread',
          turnId: capturedTurn,
          tokenUsage: capturedUsage
        }
      },
      'in'
    ),
    ...feed(
      {
        method: 'item/completed',
        params: { threadId: 'thread', turnId: capturedTurn, item: capturedItem }
      },
      'in'
    )
  ])
  expect(events).toEqual([
    expect.objectContaining({
      type: 'compaction.started',
      turnId: capturedTurn
    }),
    expect.objectContaining({
      type: 'compaction.finished',
      turnId: capturedTurn,
      outcome: 'completed',
      tokensAfter: 15712
    })
  ])
})

test("usage from before the compaction item, or another thread's, is not tokensAfter", () => {
  const { feed } = open()
  feed(
    {
      method: 'turn/started',
      params: { threadId: 'thread', turn: { id: capturedTurn } }
    },
    'in'
  )
  // The turn's usage before its compaction began.
  feed(
    {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thread',
        turnId: capturedTurn,
        tokenUsage: capturedUsage
      }
    },
    'in'
  )
  const events = compactionEvents([
    ...feed(
      {
        method: 'item/started',
        params: { threadId: 'thread', turnId: capturedTurn, item: capturedItem }
      },
      'in'
    ),
    ...feed(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'helper-thread',
          turnId: 'helper-turn',
          tokenUsage: capturedUsage
        }
      },
      'in'
    ),
    ...feed(
      {
        method: 'item/completed',
        params: { threadId: 'thread', turnId: capturedTurn, item: capturedItem }
      },
      'in'
    )
  ])
  expect(events[1]).toMatchObject({ type: 'compaction.finished' })
  expect(events[1]).not.toHaveProperty('tokensAfter')
})
