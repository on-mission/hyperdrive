import { expect, test } from 'vitest'
import { entry, turns } from '../../../conversation/test/history-fixture.js'
import { readTurns } from '../../../conversation/turns.js'
import { unreadModelName } from '../../../events/model-name.js'
import type { SessionId } from '../../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { withPages } from '../../../test/paged-history.js'
import { claude } from '../index.js'

test.each([
  '  A compacted summary.\n雪  '
])('PostCompact is preserved in readTurns: %j', async text => {
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.turn = 'vendor-1'
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({ kind: 'post-compact', value: { hook_event_name: 'PostCompact', trigger: 'manual', compact_summary: text } })}\n`
  )
  const frame = keeper.record.at(-1)
  if (frame?.kind !== 'bytes') throw new Error('Missing frame')
  const result = provider.agent.fold.apply(state, frame, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: frame.stamp.seq,
      byteOffset
    })
  })
  const notice = result.out.find(
    item => item.type === 'event' && item.event.type === 'notice'
  )
  if (text === '') {
    expect(notice).toBeUndefined()
    return
  }
  if (notice?.type !== 'event') throw new Error('Missing notice')
  expect(notice.event).toMatchObject({
    type: 'notice',
    kind: 'conversation-summary',
    message: text
  })
  const history = turns(['first', 'second'])
  history.splice(
    history.findIndex(
      item => item.type === 'turn.started' && item.turnId === 'vendor-2'
    ),
    0,
    entry('summary', notice.event)
  )
  const definition = {
    incarnation: 'binding',
    providerId: 'fake',
    settings: { model: 'm' }
  }
  const entries = history.map((change, index) => ({
    type: 'change',
    cursor: { entry: index + 1, eventIndex: null },
    incarnation: 'binding',
    definition,
    change
  }))
  const host = withPages({
    readHistory: () => ({
      definition,
      entries,
      historyRevision: entries.length
    })
  }) as never
  const parts = []
  for await (const part of readTurns(
    host,
    { sessionId: 'session-1' },
    (_provider, model) => unreadModelName(model)
  ))
    parts.push(part)
  expect(parts.map(part => part.kind)).toEqual([
    'turn',
    'harness-summary',
    'turn'
  ])
  expect(parts[1]).toMatchObject({ kind: 'harness-summary', text })
})

test.each([
  'background'
] as const)('a %s helper summary keeps its helper identity', kind => {
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.turn = 'main-turn'
  state.helpers['helper'] = {
    taskId: 'task',
    name: null,
    background: kind === 'background'
  }
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({ kind: 'post-compact', value: { hook_event_name: 'PostCompact', agent_id: 'helper', compact_summary: 'helper context' } })}\n`
  )
  const frame = keeper.record.at(-1)
  if (frame?.kind !== 'bytes') throw new Error('Missing frame')
  const result = provider.agent.fold.apply(state, frame, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: frame.stamp.seq,
      byteOffset
    })
  })
  const notice = result.out.find(
    item => item.type === 'event' && item.event.type === 'notice'
  )
  expect(notice).toMatchObject({
    event: { type: 'notice', helperId: 'helper', message: 'helper context' }
  })
  expect(notice?.type === 'event' && notice.event['turnId']).toBe(undefined)
})

test('a compaction carries what Claude said about it, and its summary is no notice', async () => {
  const provider = claude({ clientName: 'Hyper' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.turn = 'compact-command'
  state.compactCommands['compact-command'] = true
  const keeper = new FakeKeeper()
  const events = []
  for (const frame of [
    {
      kind: 'message',
      message: { type: 'system', subtype: 'status', status: 'compacting' }
    },
    {
      kind: 'post-compact',
      value: {
        hook_event_name: 'PostCompact',
        trigger: 'manual',
        compact_summary: ' The summary.\n'
      }
    },
    {
      kind: 'message',
      message: {
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: {
          trigger: 'manual',
          pre_tokens: 18762,
          post_tokens: 4385,
          duration_ms: 3964
        }
      }
    }
  ]) {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const record = keeper.record.at(-1)
    if (record?.kind !== 'bytes') throw new Error('Missing frame')
    const result = provider.agent.fold.apply(state, record, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: record.stamp.seq,
        byteOffset
      })
    })
    state = result.state
    for (const item of result.out)
      if (item.type === 'event') events.push(item.event)
  }
  const asked = { commandId: 'compact-command', trigger: 'manual' }
  expect(events.filter(event => event.type !== 'raw')).toMatchObject([
    { type: 'compaction.started', turnId: 'compact-command', ...asked },
    {
      type: 'compaction.finished',
      turnId: 'compact-command',
      outcome: 'completed',
      message: null,
      ...asked,
      tokensBefore: 18762,
      tokensAfter: 4385,
      durationMs: 3964,
      summary: ' The summary.\n'
    }
  ])
  const history = turns(['first', 'second'])
  history.splice(
    history.findIndex(
      item => item.type === 'turn.started' && item.turnId === 'vendor-2'
    ),
    0,
    // The host gives the attempt its public id.
    entry('finished', { ...events.at(-1), attemptId: 'attempt-1' })
  )
  const definition = {
    incarnation: 'binding',
    providerId: 'fake',
    settings: { model: 'm' }
  }
  const entries = history.map((change, index) => ({
    type: 'change',
    cursor: { entry: index + 1, eventIndex: null },
    incarnation: 'binding',
    definition,
    change
  }))
  const host = withPages({
    readHistory: () => ({
      definition,
      entries,
      historyRevision: entries.length
    })
  }) as never
  const parts = []
  for await (const part of readTurns(
    host,
    { sessionId: 'session-1' },
    (_provider, model) => unreadModelName(model)
  ))
    parts.push(part)
  expect(parts.find(part => part.kind === 'harness-summary')).toMatchObject({
    text: ' The summary.\n'
  })
})

const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`

test.each([
  ['nothing', undefined, undefined],
  ['its own turn on', [uuid(3), 'reply'], 0],
  ['the turn before on', [uuid(2), 'reply', uuid(3)], 1],
  ['partway through an earlier turn', ['reply 1', 'other', uuid(2)], 2],
  ['messages after the newest one sent', ['reply 3'], 0],
  ['a message nothing places', ['reply', uuid(2), uuid(3)], null],
  ['messages from a turn long gone', ['reply 0', uuid(1)], null]
])('Claude says it kept %s', (_what, uuids, expected) => {
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.turn = uuid(3)
  state.recentTurns = [uuid(1), uuid(2), uuid(3)]
  state.recentMessages = [
    ['reply 0', uuid(0)],
    ['reply 1', uuid(1)],
    ['reply 3', uuid(3)]
  ]
  state.compaction = 'attempt'
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({
      kind: 'message',
      message: {
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: {
          trigger: 'auto',
          pre_tokens: 9,
          ...(uuids === undefined
            ? {}
            : { preserved_messages: { anchor_uuid: 'summary', uuids } })
        }
      }
    })}\n`
  )
  const frame = keeper.record.at(-1)
  if (frame?.kind !== 'bytes') throw new Error('Missing frame')
  const { out } = provider.agent.fold.apply(state, frame, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: frame.stamp.seq,
      byteOffset
    })
  })
  const finished = out.find(
    item => item.type === 'event' && item.event.type === 'compaction.finished'
  )
  if (finished?.type !== 'event') throw new Error('Missing finish')
  expect(finished.event).toMatchObject({ outcome: 'completed' })
  expect(finished.event['keptTurns']).toBe(expected)
})

test('a message of the conversation itself is placed in its turn, a helper’s or a replayed one is not', () => {
  const provider = claude({ clientName: 'Hyper' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  const keeper = new FakeKeeper()
  const feed = (turn: string, message: Record<string, unknown>) => {
    state.turn = turn
    keeper.inbound(`${JSON.stringify({ kind: 'message', message })}\n`)
    const frame = keeper.record.at(-1)
    if (frame?.kind !== 'bytes') throw new Error('Missing frame')
    ;({ state } = provider.agent.fold.apply(state, frame, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: frame.stamp.seq,
        byteOffset
      })
    }))
  }
  const said = (type: string, id: string, more = {}) => ({
    type,
    uuid: id,
    message: { role: type, content: [{ type: 'text', text: id }] },
    ...more
  })
  feed(uuid(1), said('assistant', 'one'))
  feed(uuid(1), said('assistant', 'helper', { parent_tool_use_id: 'tool' }))
  feed(uuid(1), said('user', 'result'))
  feed(uuid(2), said('user', 'older', { isReplay: true }))
  feed(uuid(2), said('assistant', 'two'))
  expect(state.recentMessages).toEqual([
    ['one', uuid(1)],
    ['result', uuid(1)],
    ['two', uuid(2)]
  ])
})
