import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldOutput } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

// `_x.ai/compact_conversation` as Grok 1.0.116 answered it: idle, during a
// running turn (it compacts at once, inside the turn), and refused.

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })
const parent = 'vendor-1'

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

const session = () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  let state = started.state
  const outs: FoldOutput<Body>[] = []
  let seq = 0
  const feed = (dir: 'in' | 'out', value: unknown) => {
    seq += 1
    const at = seq
    const next = provider.agent.fold.apply(state, entry(at, dir, value), {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq: at,
        byteOffset
      })
    })
    state = next.state
    outs.push(...next.out)
  }
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  feed('out', JSON.parse(Buffer.from(initialize.bytes).toString()))
  feed('in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  feed('out', {
    jsonrpc: '2.0',
    id: 'session',
    method: 'session/new',
    params: {}
  })
  feed('in', { jsonrpc: '2.0', id: 'session', result: { sessionId: parent } })
  const compact = (commandId: string, instructions?: string) => {
    const encoded = provider.agent.driver.encode(
      state,
      {
        type: 'compact',
        ...(instructions === undefined ? {} : { instructions })
      },
      commandId
    )
    if (!Array.isArray(encoded)) throw new Error('compact was refused')
    for (const item of encoded) {
      if ('note' in item) {
        // The note goes in the record before the request, as the host writes it.
        seq += 1
        const at = seq
        const next = provider.agent.fold.apply(
          state,
          {
            kind: 'note',
            opId: `note-${at}`,
            bytes: Buffer.from(
              JSON.stringify({
                type: 'command-note',
                commandId,
                note: item.note
              })
            ),
            stamp: { seq: at, wallMs: at, monoMs: at, formatVersion: 1 }
          },
          {
            incarnation,
            startByte: 0,
            anchorAt: byteOffset => ({
              incarnation,
              connection,
              dir: 'note',
              seq: at,
              byteOffset
            })
          }
        )
        state = next.state
        outs.push(...next.out)
        continue
      }
      if ('bytes' in item)
        feed('out', JSON.parse(Buffer.from(item.bytes).toString()))
    }
    return encoded
  }
  const shown = () =>
    outs.flatMap(item =>
      item.type === 'event' || item.type === 'final'
        ? [item.event as Record<string, unknown>]
        : []
    )
  return { feed, compact, shown, state: () => state }
}

const completed = (before: number, after: number) => ({
  jsonrpc: '2.0',
  method: '_x.ai/session_notification',
  params: {
    sessionId: parent,
    update: {
      sessionUpdate: 'auto_compact_completed',
      tokens_before: before,
      tokens_after: after,
      summary_preview: null
    }
  }
})

const view = (events: Record<string, unknown>[]) =>
  events
    .filter(item =>
      [
        'turn.started',
        'compaction.started',
        'compaction.finished',
        'turn.completed'
      ].includes(String(item['type']))
    )
    .map(item => [
      item['type'],
      item['turnId'],
      item['commandId'] ?? null,
      item['outcome'] ?? null
    ])

test('idle, compact() sends compact_conversation and is a turn of its own', () => {
  const grok = session()
  const encoded = grok.compact('k1', 'Keep the words.')
  const sent = encoded.find(item => 'bytes' in item)
  if (sent === undefined || !('bytes' in sent)) throw new Error('nothing sent')
  expect(JSON.parse(Buffer.from(sent.bytes).toString())).toEqual({
    jsonrpc: '2.0',
    id: 'command/k1/0',
    method: '_x.ai/compact_conversation',
    params: { sessionId: parent, customInstructions: 'Keep the words.' }
  })
  grok.feed('in', completed(23872, 23000))
  grok.feed('in', { jsonrpc: '2.0', id: 'command/k1/0', result: {} })
  expect(view(grok.shown())).toEqual([
    ['turn.started', 'k1', null, null],
    ['compaction.started', 'k1', 'k1', null],
    ['compaction.finished', 'k1', 'k1', 'completed'],
    ['turn.completed', 'k1', null, 'completed']
  ])
  expect(
    grok.shown().find(item => item['type'] === 'compaction.finished')
  ).toMatchObject({ tokensBefore: 23872, tokensAfter: 23000 })
  expect(grok.shown().some(item => item['unreported'] !== undefined)).toBe(
    false
  )
  expect(grok.state().turn).toBe(null)
})

test('during a turn, the compaction joins that turn and the turn goes on', () => {
  const grok = session()
  grok.feed('out', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    method: 'session/prompt',
    params: { sessionId: parent, prompt: [] }
  })
  grok.compact('k2')
  grok.feed('in', completed(24376, 24359))
  grok.feed('in', { jsonrpc: '2.0', id: 'command/k2/0', result: {} })
  expect(grok.state().turn?.id).toBe('c1')
  grok.feed('in', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    result: { stopReason: 'end_turn' }
  })
  expect(view(grok.shown())).toEqual([
    ['turn.started', 'c1', null, null],
    ['compaction.started', 'c1', 'k2', null],
    ['compaction.finished', 'c1', 'k2', 'completed'],
    ['turn.completed', 'c1', null, 'completed']
  ])
})

test('an answer with no compaction shown says so', () => {
  const grok = session()
  grok.compact('k9')
  grok.feed('in', { jsonrpc: '2.0', id: 'command/k9/0', result: {} })
  expect(
    grok.shown().find(item => item['type'] === 'compaction.finished')
  ).toMatchObject({ turnId: 'k9', outcome: 'completed', unreported: true })
})

test('a refused compaction ends with Grok’s words', () => {
  const grok = session()
  grok.compact('k3')
  grok.feed('in', {
    jsonrpc: '2.0',
    id: 'command/k3/0',
    error: {
      code: -32603,
      message: 'Internal error',
      data: 'nothing to compact'
    }
  })
  const finished = grok
    .shown()
    .find(item => item['type'] === 'compaction.finished')
  expect(finished).toMatchObject({
    commandId: 'k3',
    outcome: 'failed',
    turnId: 'k3'
  })
  expect(typeof finished?.['message']).toBe('string')
  expect(
    grok.shown().find(item => item['type'] === 'turn.completed')
  ).toMatchObject({
    turnId: 'k3',
    outcome: 'failed'
  })
})

test('a second compact() while one is unanswered is refused, and allowed again after', () => {
  const grok = session()
  grok.compact('k5')
  const second = provider.agent.driver.encode(
    grok.state(),
    { type: 'compact' },
    'k6'
  )
  expect(second).toMatchObject({ refused: { code: 'turn-running' } })
  grok.feed('in', completed(100, 90))
  grok.feed('in', { jsonrpc: '2.0', id: 'command/k5/0', result: {} })
  expect(grok.state().turn).toBe(null)
  expect(Array.isArray(grok.compact('k7'))).toBe(true)
})

test('one compact() is credited with one compaction only', () => {
  const grok = session()
  grok.feed('out', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    method: 'session/prompt',
    params: { sessionId: parent, prompt: [] }
  })
  grok.compact('k8')
  grok.feed('in', completed(30000, 20000))
  // Grok's own automatic compaction before the request is answered.
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: {
      sessionId: parent,
      update: { sessionUpdate: 'auto_compact_started' }
    }
  })
  grok.feed('in', completed(20000, 15000))
  grok.feed('in', { jsonrpc: '2.0', id: 'command/k8/0', result: {} })
  const finished = grok
    .shown()
    .filter(item => item['type'] === 'compaction.finished')
    .map(item => item['commandId'] ?? null)
  expect(finished).toEqual(['k8', null])
})

test('the note alone marks the request, so a second compact() right behind it is refused', () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  let state = started.state
  const apply = (item: RecordEntry) => {
    state = provider.agent.fold.apply(state, item, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: item.kind === 'bytes' ? item.dir : 'note',
        seq: item.stamp.seq,
        byteOffset
      })
    }).state
  }
  apply(
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: {}
    })
  )
  apply(
    entry(2, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: parent }
    })
  )
  const first = provider.agent.driver.encode(state, { type: 'compact' }, 'k9')
  if (!Array.isArray(first)) throw new Error('compact was refused')
  const note = first.find(item => 'note' in item)
  if (note === undefined || !('note' in note)) throw new Error('no note')
  apply({
    kind: 'note',
    opId: 'note-3',
    bytes: Buffer.from(
      JSON.stringify({ type: 'command-note', commandId: 'k9', note: note.note })
    ),
    stamp: { seq: 3, wallMs: 3, monoMs: 3, formatVersion: 1 }
  })
  // The request's bytes are not in the record yet.
  expect(
    provider.agent.driver.encode(state, { type: 'compact' }, 'k10')
  ).toMatchObject({
    refused: { code: 'turn-running' }
  })
})

const bare = () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  let state = started.state
  let seq = 0
  const apply = (item: Omit<RecordEntry, 'stamp'> & { stamp?: never }) => {
    seq += 1
    const at = seq
    const full = {
      ...item,
      stamp: { seq: at, wallMs: at, monoMs: at, formatVersion: 1 }
    } as RecordEntry
    state = provider.agent.fold.apply(state, full, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: full.kind === 'bytes' ? full.dir : 'note',
        seq: at,
        byteOffset
      })
    }).state
  }
  const frame = (dir: 'in' | 'out', value: unknown) =>
    apply({
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(value)}\n`)
    } as never)
  const note = (body: Record<string, unknown>) =>
    apply({
      kind: 'note',
      opId: `note-${seq + 1}`,
      bytes: Buffer.from(JSON.stringify(body))
    } as never)
  frame('out', {
    jsonrpc: '2.0',
    id: 'session',
    method: 'session/new',
    params: {}
  })
  frame('in', { jsonrpc: '2.0', id: 'session', result: { sessionId: parent } })
  const compactAllowed = (commandId: string) =>
    Array.isArray(
      provider.agent.driver.encode(state, { type: 'compact' }, commandId)
    )
  return { frame, note, compactAllowed, state: () => state }
}

test('a refused write of the request clears its mark', () => {
  const grok = bare()
  grok.note({
    type: 'command-note',
    commandId: 'k11',
    note: { type: 'compact-requested' }
  })
  expect(grok.compactAllowed('k12')).toBe(false)
  // Keeper refused the request's bytes: Grok never saw it.
  grok.note({
    type: 'command-write-refused',
    commandId: 'k11',
    action: 1,
    code: 'refused'
  })
  expect(grok.state().compactAsked).toBe(null)
  expect(grok.state().compactCommands).toEqual({})
  expect(grok.compactAllowed('k12')).toBe(true)
})

test('an older host’s /compact turn ending clears the mark it set', () => {
  // 0fc6ddec wrote the same note, then compacted with the prompt `/compact`.
  const grok = bare()
  grok.note({
    type: 'command-note',
    commandId: 'k13',
    note: { type: 'compact-requested' }
  })
  grok.frame('out', {
    jsonrpc: '2.0',
    id: 'command/k13/0',
    method: 'session/prompt',
    params: { sessionId: parent, prompt: [{ type: 'text', text: '/compact' }] }
  })
  grok.frame('in', completed(5000, 4000))
  grok.frame('in', {
    jsonrpc: '2.0',
    id: 'command/k13/0',
    result: { stopReason: 'end_turn' }
  })
  expect(grok.state().turn).toBe(null)
  expect(grok.state().compactAsked).toBe(null)
  expect(grok.compactAllowed('k14')).toBe(true)
})
