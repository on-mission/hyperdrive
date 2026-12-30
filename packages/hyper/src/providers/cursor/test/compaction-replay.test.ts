import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, MessageAnchor } from '../../../keeper/record.js'
import { incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const connection = stdio
const sessionId = 'session' as SessionId

const entry = (
  seq: number,
  dir: 'in' | 'out',
  value: unknown
): import('../../../keeper/record.js').RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

test('compaction attempt id is stable when the host is replaced mid-compaction', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  let state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const startedAt = { seq: 8, byteOffset: 4 }
  const apply = (item: import('../../../keeper/record.js').RecordEntry) =>
    bundle.agent.fold.apply(state, item, {
      incarnation,
      startByte: 0,
      anchorAt: (byteOffset): MessageAnchor => ({
        incarnation,
        connection,
        dir: item.kind === 'bytes' ? item.dir : 'in',
        seq: item.stamp.seq,
        byteOffset
      })
    })
  const started = apply(
    entry(startedAt.seq, 'in', {
      kind: 'delta',
      update: { type: 'summary-started' }
    })
  )
  const attemptId = started.out.find(
    output =>
      output.type === 'event' && output.event.type === 'compaction.started'
  )
  if (
    attemptId?.type !== 'event' ||
    attemptId.event.type !== 'compaction.started'
  )
    throw new Error('missing compaction.started')
  state = started.state

  state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] },
    body: {
      agentId: 'agent-1',
      settings: {},
      tools: [],
      modelId: 'grok-4.7',
      context: null
    }
  }).state
  state.turn = 'turn-1'
  state.items.compactionAttemptId = null

  const replayed = apply(
    entry(startedAt.seq, 'in', {
      kind: 'delta',
      update: { type: 'summary-started' }
    })
  )
  const replayedId = replayed.out.find(
    output =>
      output.type === 'event' && output.event.type === 'compaction.started'
  )
  if (
    replayedId?.type !== 'event' ||
    replayedId.event.type !== 'compaction.started'
  )
    throw new Error('missing replayed compaction.started')
  expect(replayedId.event['attemptId']).toBe(attemptId.event['attemptId'])

  state = replayed.state
  const completed = apply(
    entry(9, 'in', {
      kind: 'delta',
      update: { type: 'summary-completed' }
    })
  )
  const finished = completed.out.find(
    output =>
      output.type === 'event' && output.event.type === 'compaction.finished'
  )
  if (
    finished?.type !== 'event' ||
    finished.event.type !== 'compaction.finished'
  )
    throw new Error('missing compaction.finished')
  expect(finished.event['attemptId']).toBe(attemptId.event['attemptId'])
})

test.each([
  [undefined, 'completed'],
  [false, 'completed'],
  [true, 'failed']
] as const)('Cursor reports a summary with failed=%s as %s once', async (failed, outcome) => {
  const { itemState, mapCursorUpdate } = await import('../events.js')
  const state = itemState()
  const map = (update: import('../events.js').Update) =>
    mapCursorUpdate(
      'session',
      'turn',
      'model',
      update,
      new Set(),
      undefined,
      state,
      {
        compactionAttemptId: () => 'attempt'
      }
    )
  expect(map({ type: 'summary-started' })).toMatchObject([
    { type: 'compaction.started', attemptId: 'attempt' }
  ])
  const completion = {
    type: 'summary-completed',
    ...(failed === undefined ? {} : { failed })
  }
  expect(map(completion)).toMatchObject([
    { type: 'compaction.finished', attemptId: 'attempt', outcome }
  ])
  expect(map(completion)).toEqual([])
})

test('helper summaries never start or finish the session compaction', async () => {
  const { itemState, mapCursorUpdate } = await import('../events.js')
  const state = itemState()
  const map = (update: import('../events.js').Update) =>
    mapCursorUpdate(
      'session',
      'turn',
      'model',
      update,
      new Set(),
      undefined,
      state,
      {
        compactionAttemptId: () => 'main-attempt'
      }
    )
  const helper = (taskUpdate: import('../events.js').Update) => ({
    type: 'tool-call-delta',
    callId: 'helper',
    taskUpdate
  })
  expect(map(helper({ type: 'summary-started' }))).toEqual([])
  expect(map(helper({ type: 'summary-completed' }))).toEqual([])
  expect(map({ type: 'summary-started' })).toMatchObject([
    { type: 'compaction.started', attemptId: 'main-attempt' }
  ])
  expect(map(helper({ type: 'summary-completed' }))).toEqual([])
  map(helper({ type: 'turn-ended' }))
  expect(map({ type: 'summary-completed' })).toMatchObject([
    {
      type: 'compaction.finished',
      attemptId: 'main-attempt',
      outcome: 'completed'
    }
  ])
})

test.each([
  [true, { fallback: true }],
  [undefined, {}]
] as const)('a summary with fallback=%s carries it on the finish', async (fallback, carried) => {
  const { itemState, mapCursorUpdate } = await import('../events.js')
  const { logEntrySchema } = await import('../../../events/schema.js')
  const state = itemState()
  const map = (update: import('../events.js').Update) =>
    mapCursorUpdate(
      'session',
      'turn',
      'model',
      update,
      new Set(),
      undefined,
      state,
      {
        compactionAttemptId: () => 'attempt'
      }
    )
  map({ type: 'summary-started', requested: true })
  // The worker's summary-completed delta, as it sends the SDK's
  // SDKSummaryMessage.fallback.
  const [finished] = map({
    type: 'summary-completed',
    requested: true,
    ...(fallback === undefined ? {} : { fallback }),
    summary: 'kept'
  })
  const entry = logEntrySchema.parse({
    ...finished,
    id: 'event',
    at: 1,
    formatVersion: 1
  })
  expect(entry).toMatchObject({
    type: 'compaction.finished',
    outcome: 'completed'
  })
  expect('fallback' in entry ? { fallback: entry.fallback } : {}).toEqual(
    carried
  )
})
