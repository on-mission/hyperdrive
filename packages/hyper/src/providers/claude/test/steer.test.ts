import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'
import { required } from './required.js'

test('a steer is accepted on queued and delivered only on echo, even after a turn boundary', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const keeper = new FakeKeeper()
  const apply = (frame: unknown, dir: 'in' | 'out') => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const last = keeper.record.at(-1)
    if (last?.kind !== 'bytes') throw new Error('missing bytes')
    const entry = { ...last, dir }
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: 'stdio#0' as ConnectionId,
          dir,
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  }
  apply({ kind: 'input', message: { uuid: 'steer-1' } }, 'out')
  expect(
    apply(
      {
        kind: 'message',
        message: {
          type: 'command_lifecycle',
          command_uuid: 'steer-1',
          state: 'queued'
        }
      },
      'in'
    )
  ).toContainEqual({
    type: 'steer-result',
    commandId: 'steer-1',
    outcome: 'accepted'
  })
  const ending = apply(
    { kind: 'message', message: { type: 'result', is_error: false } },
    'in'
  )
  const ended = ending.find(
    output => output.type === 'turn-ended' && output.settled
  )
  if (ended?.type !== 'turn-ended' || !ended.settled)
    throw new Error('missing body')
  expect(
    bundle.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] },
      sessionId: 'session' as SessionId,
      incarnation,
      body: ended.body
    }).state.steers
  ).toEqual({ 'steer-1': { accepted: true } })
  const delivered = apply(
    {
      kind: 'message',
      message: {
        type: 'user',
        uuid: 'steer-1',
        message: { content: [{ type: 'text', text: 'hi' }] }
      }
    },
    'in'
  )
  expect(delivered).toContainEqual({
    type: 'steer-delivered',
    commandId: 'steer-1',
    turnId: 'steer-1'
  })
  expect(delivered.some(output => output.type === 'steer-result')).toBe(false)
  expect(state.steers).toEqual({})
})

test('Stop survives replay, keeps unacknowledged steers pending, and cuts the later stopped generation', async () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  state.steers['queued'] = { accepted: true }
  state.steers['waiting'] = { accepted: false }
  await writer.note(lease, {
    opId: (await import('../../../keeper/record.js')).opId.note(
      incarnation,
      'interrupt-intent',
      'stop-1'
    ),
    bytes: Buffer.from(
      JSON.stringify({
        type: 'interrupt-intent',
        commandId: 'stop-1',
        reason: 'stop'
      })
    )
  })
  const note = required(keeper.record.at(-1))
  const context = (dir: 'in' | 'note', seq: number) => ({
    incarnation,
    startByte: 0,
    anchorAt: (byteOffset: number) =>
      ({
        incarnation,
        connection:
          dir === 'note' ? ('note' as const) : ('stdio#0' as ConnectionId),
        dir,
        seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  const stopped = bundle.agent.fold.apply(
    state,
    note,
    context('note', note.stamp.seq)
  ).out
  expect(
    stopped.some(
      output => output.type === 'steer-result' && output.commandId === 'waiting'
    )
  ).toBe(false)
  expect(
    stopped.some(
      output => output.type === 'steer-result' && output.commandId === 'queued'
    )
  ).toBe(false)
  keeper.inbound(
    '{"kind":"message","message":{"type":"result","is_error":false}}\n'
  )
  const result = required(keeper.record.at(-1))
  const ending = bundle.agent.fold.apply(
    state,
    result,
    context('in', result.stamp.seq)
  ).out
  expect(
    ending.some(
      output =>
        output.type === 'event' &&
        output.event.type === 'turn.completed' &&
        output.event['outcome'] === 'completed'
    )
  ).toBe(true)
  const end = ending.find(
    output => output.type === 'turn-ended' && output.settled
  )
  if (end?.type !== 'turn-ended' || !end.settled)
    throw new Error('missing settled body')
  const b = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: end.body
  }).state
  keeper.inbound(
    '{"kind":"message","message":{"type":"user","uuid":"queued","message":{"content":"later"}}}\n'
  )
  const echo = required(keeper.record.at(-1))
  const cut = bundle.agent.fold.apply(
    b,
    echo,
    context('in', echo.stamp.seq)
  ).out
  expect(
    cut.filter(
      output => output.type === 'event' && output.event.type === 'notice'
    )
  ).toHaveLength(1)
  expect(cut).toContainEqual({
    type: 'steer-delivered',
    commandId: 'queued',
    turnId: 'queued'
  })
  expect(
    cut.some(
      output => output.type === 'send' && output.actionId === 'cut/queued'
    )
  ).toBe(true)
  await writer.release(lease)
})

test('Stop alone does not prove an unacknowledged steer was not delivered', async () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  state.steers['waiting'] = { accepted: false }
  await writer.note(lease, {
    opId: (await import('../../../keeper/record.js')).opId.note(
      incarnation,
      'interrupt-intent',
      'stop-1'
    ),
    bytes: Buffer.from(
      JSON.stringify({
        type: 'interrupt-intent',
        commandId: 'stop-1',
        reason: 'stop'
      })
    )
  })
  const note = required(keeper.record.at(-1))
  const out = bundle.agent.fold.apply(state, note, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq: note.stamp.seq,
      byteOffset
    })
  }).out
  expect(
    out.some(item => item.type === 'steer-result' && item.outcome === 'missed')
  ).toBe(false)
  await writer.release(lease)
})

test('a stop folded with no turn open leaves the next turn’s failures as failures', async () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  const stop = async (id: string) => {
    await writer.note(lease, {
      opId: (await import('../../../keeper/record.js')).opId.note(
        incarnation,
        'interrupt-intent',
        id
      ),
      bytes: Buffer.from(
        JSON.stringify({
          type: 'interrupt-intent',
          commandId: id,
          reason: 'stop'
        })
      )
    })
    const note = required(keeper.record.at(-1))
    bundle.agent.fold.apply(state, note, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: 'note',
        dir: 'note',
        seq: note.stamp.seq,
        byteOffset
      })
    })
  }
  await stop('stop-idle')
  expect(state.interruptReason).toBeNull()
  state.turn = 'turn-1'
  await stop('stop-running')
  expect(state.interruptReason).toBe('stop')
  await writer.release(lease)
})
