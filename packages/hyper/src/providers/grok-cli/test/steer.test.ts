import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { grok } from '../index.js'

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

const apply = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  item: RecordEntry
) =>
  provider.agent.fold.apply(state, item, {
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

const session = () => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  for (const item of [
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'initialize',
      method: 'initialize',
      params: {}
    }),
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} }),
    entry(3, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: {}
    }),
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  ])
    state = apply(state, item).state
  return state
}

const running = () => {
  const state = session()
  return apply(
    state,
    entry(5, 'out', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      method: 'session/prompt',
      params: {}
    })
  ).state
}

const interject = {
  jsonrpc: '2.0',
  id: 'command/s1/0',
  method: '_x.ai/interject',
  params: { sessionId: 'vendor-1', text: 'ctx\n\nNEXT' }
}

const queued = {
  jsonrpc: '2.0',
  id: 'command/s1/0',
  result: { result: { status: 'queued' } }
}

const notice = {
  jsonrpc: '2.0',
  method: '_x.ai/session/interjection',
  params: { sessionId: 'vendor-1', text: 'ctx\n\nNEXT' }
}

const kinds = (out: readonly { type: string; outcome?: string }[]) =>
  out.map(item =>
    item.type === 'steer-result' ? `steer:${item.outcome}` : item.type
  )

test('a queued interject reply and the notice each confirm, in either order', () => {
  const replyFirst = running()
  const state = apply(replyFirst, entry(6, 'out', interject)).state
  expect(state.steers[JSON.stringify('command/s1/0')]?.outcome).toBe('pending')
  const replied = apply(state, entry(7, 'in', queued))
  expect(kinds(replied.out)).toEqual(['raw', 'steer:accepted'])
  expect(replied.state.steers[JSON.stringify('command/s1/0')]?.outcome).toBe(
    'accepted'
  )
  const afterNotice = apply(replied.state, entry(8, 'in', notice))
  expect(kinds(afterNotice.out)).toEqual(['raw', 'steer-delivered'])
  expect(afterNotice.state.steers[JSON.stringify('command/s1/0')]).toBe(
    undefined
  )

  let flipped = apply(running(), entry(6, 'out', interject)).state
  const noticed = apply(flipped, entry(7, 'in', notice))
  expect(kinds(noticed.out)).toEqual(['raw', 'steer-delivered'])
  flipped = noticed.state
  expect(flipped.steers[JSON.stringify('command/s1/0')]?.outcome).toBe(
    'pending'
  )
  const lateReply = apply(flipped, entry(8, 'in', queued))
  expect(kinds(lateReply.out)).toEqual(['raw', 'steer:accepted'])
  expect(lateReply.state.steers[JSON.stringify('command/s1/0')]).toBe(undefined)
})

test('an ambiguous interject error is unknown, and a turn end leaves one pending', () => {
  const refused = apply(
    apply(running(), entry(6, 'out', interject)).state,
    entry(7, 'in', {
      jsonrpc: '2.0',
      id: 'command/s1/0',
      error: { code: -32603, message: 'no' }
    })
  )
  expect(kinds(refused.out)).toEqual(['raw', 'steer-unknown'])
  expect(refused.state.steers[JSON.stringify('command/s1/0')]?.outcome).toBe(
    'pending'
  )

  const ended = apply(
    apply(running(), entry(6, 'out', interject)).state,
    entry(7, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'cancelled' }
    })
  )
  expect(kinds(ended.out)).not.toContain('steer:missed')
  expect(kinds(ended.out)).not.toContain('steer:accepted')
  expect(ended.out).toContainEqual({
    type: 'turn-ended',
    turnId: 'c1',
    settled: false
  })
  expect(ended.state.steers[JSON.stringify('command/s1/0')]?.outcome).toBe(
    'pending'
  )
  expect(ended.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        outcome: 'interrupted'
      })
    })
  )
})

test('a replaced host accepts the queued reply and delivers it once', () => {
  const first = apply(
    running(),
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn' }
    })
  )
  const boundary = first.out.find(
    item => item.type === 'turn-ended' && item.settled
  )
  if (boundary?.type !== 'turn-ended' || !boundary.settled)
    throw new Error('the first turn did not settle')
  const prompt = {
    jsonrpc: '2.0',
    id: 'command/c2/0',
    method: 'session/prompt',
    params: {}
  }
  const result = {
    jsonrpc: '2.0',
    id: 'command/c2/0',
    result: { stopReason: 'end_turn' }
  }
  let open = apply(first.state, entry(7, 'out', prompt)).state
  open = apply(open, entry(8, 'out', interject)).state
  const ended = apply(open, entry(9, 'in', result))
  expect(ended.out).toContainEqual({
    type: 'turn-ended',
    turnId: 'c2',
    settled: false
  })
  expect(
    ended.out.some(item => item.type === 'turn-ended' && item.settled)
  ).toBe(false)
  const replaced = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: boundary.body
  })
  let state = replaced.state
  const replayed = []
  for (const item of [
    entry(7, 'out', prompt),
    entry(8, 'out', interject),
    entry(9, 'in', result),
    entry(10, 'in', queued),
    entry(11, 'in', notice)
  ]) {
    const next = apply(state, item)
    state = next.state
    replayed.push(...next.out)
  }
  expect(replayed.filter(item => item.type === 'steer-result')).toEqual([
    { type: 'steer-result', commandId: 's1', outcome: 'accepted' }
  ])
  expect(replayed.filter(item => item.type === 'steer-delivered')).toEqual([
    { type: 'steer-delivered', commandId: 's1' }
  ])
  expect(replayed.some(item => item.type === 'send')).toBe(false)
  expect(state.steers[JSON.stringify('command/s1/0')]).toBe(undefined)
  const again = apply(
    state,
    entry(12, 'out', {
      jsonrpc: '2.0',
      id: 'command/c3/0',
      method: 'session/prompt',
      params: {}
    })
  ).state
  const done = apply(
    again,
    entry(13, 'in', {
      jsonrpc: '2.0',
      id: 'command/c3/0',
      result: { stopReason: 'end_turn' }
    })
  )
  expect(done.out).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', turnId: 'c3', settled: true })
  )
})

test('a permission change still asks the host to restart', () => {
  const encoded = provider.agent.driver.encode(
    session(),
    {
      type: 'set-model',
      settings: { model: 'grok-4.7', settings: { permission: 'full' } }
    },
    'model'
  )
  expect(encoded).toMatchObject({
    refused: { code: 'restart-required' }
  })
})

test('the echoed interjectionId names the steer, even when two share their words', () => {
  const sent = (id: string) => ({
    jsonrpc: '2.0',
    id: `command/${id}/0`,
    method: '_x.ai/interject',
    params: { sessionId: 'vendor-1', text: 'again', interjectionId: id }
  })
  let state = apply(running(), entry(6, 'out', sent('s1'))).state
  state = apply(state, entry(7, 'out', sent('s2'))).state
  // Grok 1.0.116 echoes the top-level interjectionId on its notice.
  const echoed = apply(
    state,
    entry(8, 'in', {
      jsonrpc: '2.0',
      method: '_x.ai/session/interjection',
      params: { sessionId: 'vendor-1', text: 'again', interjectionId: 's2' }
    })
  )
  expect(echoed.out).toContainEqual({
    type: 'steer-delivered',
    commandId: 's2'
  })
  expect(
    echoed.out.some(
      item => item.type === 'steer-delivered' && item.commandId === 's1'
    )
  ).toBe(false)
})

test('the driver sends the command id as interjectionId', () => {
  const state = running()
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'steer', text: 'NEXT' } as never,
    's9'
  )
  if (!Array.isArray(encoded)) throw new Error('steer was refused')
  expect(JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString())).toEqual({
    jsonrpc: '2.0',
    id: 'command/s9/0',
    method: '_x.ai/interject',
    params: { sessionId: 'vendor-1', text: 'NEXT', interjectionId: 's9' }
  })
})
