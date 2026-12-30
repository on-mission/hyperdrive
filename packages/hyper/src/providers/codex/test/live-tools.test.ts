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
import type { Body } from '../state.js'

const incarnation = 'live-tools' as Incarnation
const connection = 'stdio#0' as ConnectionId
const tools = { name: 'app', hash: 'empty', tools: [] }
const base = {
  nodeBinary: process.execPath,
  folder: '/tmp',
  socketRoot: '/tmp',
  sessionId: 's' as SessionId,
  incarnation,
  settings: {},
  tools
}
const provider = codex({ clientName: 'Hyper' })
const frame = (value: unknown, seq: number) => {
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(value)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const context: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
  return { entry, context }
}
const apply = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  value: unknown,
  seq = 1
) => {
  const { entry, context } = frame(value, seq)
  return provider.agent.fold.apply(state, entry, context).out
}

const recordSend = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  output: { bytes: Uint8Array }
) => {
  const { entry, context } = frame(
    JSON.parse(Buffer.from(output.bytes).toString()),
    2
  )
  provider.agent.fold.apply(state, { ...entry, dir: 'out' }, context)
}

test('takeover after an older host wrote thread/start does not create a second thread', () => {
  const { state } = provider.agent.fold.initial({
    ...base,
    mode: 'continue',
    body: { thread: null, settings: {} }
  })
  apply(state, { id: 'initialize', result: {} })
  state.rpc[JSON.stringify('thread')] = 'thread/start'
  const out = apply(state, {
    id: 'hyper/live-tools-config',
    result: { config: {} }
  })
  expect(out).not.toContainEqual(
    expect.objectContaining({ actionId: 'thread' })
  )
})

test('a pending tool-list notification keeps the turn unsettled and an admitted old call can finish', () => {
  const old = {
    name: 'app',
    hash: 'old',
    tools: [
      {
        name: 'old',
        description: 'old',
        schemaVersion: 1,
        inputSchema: { type: 'object', properties: {} }
      }
    ]
  }
  const next = {
    name: 'app',
    hash: 'new',
    tools: [
      {
        name: 'new',
        description: 'new',
        schemaVersion: 1,
        inputSchema: { type: 'object', properties: {} }
      }
    ]
  }
  const { state } = provider.agent.fold.initial({
    ...base,
    tools: old,
    mode: 'new'
  })
  state.thread = 'thread'
  state.turn = 'turn'
  const socket = (value: unknown, seq: number) => {
    const entry = frame(value, seq)
    const channel = 'hyper-tools#1' as ConnectionId
    return provider.agent.fold.apply(
      state,
      { ...entry.entry, connection: channel },
      {
        ...entry.context,
        anchorAt: offset => ({
          ...entry.context.anchorAt(offset),
          connection: channel
        })
      }
    ).out
  }
  socket({ id: 1, method: 'initialize', params: {} }, 1)
  const call = socket(
    { id: 2, method: 'tools/call', params: { name: 'old', arguments: {} } },
    2
  ).find(x => x.type === 'request-opened')
  if (call?.type !== 'request-opened') throw Error('old call not opened')
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'set-host-tools', tools: next },
    'change'
  )
  if (
    !Array.isArray(encoded) ||
    encoded[0] === undefined ||
    !('note' in encoded[0])
  )
    throw Error('missing change note')
  const { entry, context } = frame({}, 3)
  const changed = provider.agent.fold.apply(
    state,
    {
      kind: 'note',
      stamp: entry.stamp,
      opId: 'change',
      bytes: Buffer.from(
        JSON.stringify({
          type: 'command-note',
          commandId: 'change',
          note: encoded[0].note
        })
      )
    },
    context
  ).out
  expect(changed.some(x => x.type === 'send')).toBe(true)
  expect(
    provider.agent.driver.encode(
      state,
      {
        type: 'tool-result',
        request: call.request,
        result: { text: 'done', failed: false }
      },
      call.request
    )
  ).toEqual(expect.any(Array))
  const ended = apply(
    state,
    {
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }
    },
    4
  )
  expect(ended).toContainEqual({
    type: 'turn-ended',
    turnId: 'turn',
    settled: false
  })
})

test('a failed change rolls back to the saved list before replaying an old call', () => {
  const set = (name: string) => ({
    name: 'app',
    hash: name,
    tools: [
      {
        name,
        description: name,
        schemaVersion: 1,
        inputSchema: { type: 'object' }
      }
    ]
  })
  const alpha = set('alpha')
  const beta = set('beta')
  const gamma = set('gamma')
  const channel = 'hyper-tools#1' as ConnectionId
  const initial = provider.agent.fold.initial({
    ...base,
    mode: 'new',
    tools: alpha
  }).state
  initial.socket.selected = structuredClone(alpha)
  initial.socket.initialized = { [channel]: true }
  const body: Body = {
    thread: 'thread',
    settings: {},
    socket: structuredClone(initial.socket),
    liveTools: true
  }
  const live = provider.agent.fold.initial({
    ...base,
    mode: 'continue',
    body,
    tools: alpha
  }).state
  live.turn = 'turn'
  const recorded: Array<{ entry: RecordEntry; context: FoldContext }> = []
  const push = (entry: RecordEntry, context: FoldContext) => {
    recorded.push({ entry, context })
    return provider.agent.fold.apply(live, entry, context).out
  }
  const change = (
    id: string,
    target: typeof alpha,
    seq: number,
    outcome: 'partial' | 'written'
  ) => {
    const encoded = provider.agent.driver.encode(
      live,
      { type: 'set-host-tools', tools: target },
      id
    )
    if (
      !Array.isArray(encoded) ||
      encoded[0] === undefined ||
      !('note' in encoded[0])
    )
      throw Error('missing change note')
    const { entry, context } = frame({}, seq)
    const out = push(
      {
        kind: 'note',
        stamp: entry.stamp,
        opId: id,
        bytes: Buffer.from(
          JSON.stringify({
            type: 'command-note',
            commandId: id,
            note: encoded[0].note
          })
        )
      },
      context
    )
    const send = out.find(item => item.type === 'send')
    if (send?.type !== 'send') throw Error('missing notification')
    push(
      {
        kind: 'write-outcome',
        stamp: {
          seq: seq + 1,
          wallMs: seq + 1,
          monoMs: seq + 1,
          formatVersion: 1
        },
        opId: opId.send(incarnation, send.actionId),
        attemptSeq: seq,
        outcome
      },
      context
    )
  }
  change('beta', beta, 1, 'partial')
  const input = frame(
    { id: 7, method: 'tools/call', params: { name: 'alpha', arguments: {} } },
    3
  )
  const socketContext = {
    ...input.context,
    anchorAt: (offset: number) => ({
      ...input.context.anchorAt(offset),
      connection: channel
    })
  }
  const opened = push(
    { ...input.entry, connection: channel },
    socketContext
  ).find(item => item.type === 'request-opened')
  if (opened?.type !== 'request-opened') throw Error('alpha was not opened')
  const reply = provider.agent.driver.encode(
    live,
    {
      type: 'tool-result',
      request: opened.request,
      result: { text: 'alpha result', failed: false }
    },
    opened.request
  )
  if (!Array.isArray(reply) || reply[0] === undefined || !('bytes' in reply[0]))
    throw Error('missing alpha reply')
  const operation = opId.command(incarnation, opened.request, 0)
  push(
    {
      kind: 'bytes',
      dir: 'out',
      connection: channel,
      opId: operation,
      bytes: reply[0].bytes,
      stamp: { seq: 4, wallMs: 4, monoMs: 4, formatVersion: 1 }
    },
    socketContext
  )
  push(
    {
      kind: 'write-outcome',
      opId: operation,
      attemptSeq: 4,
      outcome: 'written',
      stamp: { seq: 5, wallMs: 5, monoMs: 5, formatVersion: 1 }
    },
    socketContext
  )
  change('gamma', gamma, 6, 'written')
  const replay = provider.agent.fold.initial({
    ...base,
    mode: 'continue',
    body,
    tools: gamma
  }).state
  replay.turn = 'turn'
  const outputs = recorded.flatMap(
    ({ entry, context }) =>
      provider.agent.fold.apply(replay, entry, context).out
  )
  expect(outputs).toContainEqual(
    expect.objectContaining({ type: 'request-opened', request: opened.request })
  )
  expect(
    outputs.filter(
      item =>
        item.type === 'send' &&
        Buffer.from(item.bytes).toString().includes('Unknown tool')
    )
  ).toEqual([])
  expect(replay.declaredTools).toEqual(gamma)
})
