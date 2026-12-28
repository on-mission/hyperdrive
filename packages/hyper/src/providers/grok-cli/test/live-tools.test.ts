import { expect, test } from 'vitest'
import type { DeclaredToolSet, SessionId } from '../../../events/values.js'
import {
  type ConnectionId,
  type Incarnation,
  opId,
  type RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { grok } from '../index.js'
import type { State } from '../state.js'

const incarnation = 'live-tools' as Incarnation
const stdio = 'stdio#0' as ConnectionId
const channel = 'hyper-tools#1' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })
const betaId = '000000000000001-0123456789abcdef'
const gammaId = '000000000000002-fedcba9876543210'
const promptA = '000000000000003-abcdef0123456789'
const promptB = '000000000000004-fedcba9876543210'
/** grok 1.0.116 (d45bc0d81417), `_x.ai/session/update_mcp_servers`. */
const recordedUpdateReply =
  '{"jsonrpc":"2.0","id":"live-tools","result":{"result":{"ok":true}}}'

const recordedUpdate = (id?: string) => {
  const frame = JSON.parse(recordedUpdateReply) as {
    jsonrpc: '2.0'
    id: string
    result: { result: { ok: true } }
  }
  if (id !== undefined) frame.id = id
  return frame
}

const declared = (name: string): DeclaredToolSet => ({
  name: 'app',
  hash: name,
  tools:
    name === 'empty'
      ? []
      : [
          {
            name,
            description: name,
            schemaVersion: 1,
            inputSchema: { type: 'object' }
          }
        ]
})

const stamp = (seq: number) => ({
  seq,
  wallMs: seq,
  monoMs: seq,
  formatVersion: 1 as const
})

const entry = (
  seq: number,
  dir: 'in' | 'out',
  value: unknown,
  connection: ConnectionId = stdio
): RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: stamp(seq)
})

const note = (
  seq: number,
  commandId: string,
  tools: DeclaredToolSet
): RecordEntry => ({
  kind: 'note',
  opId: 'note',
  bytes: Buffer.from(
    JSON.stringify({
      type: 'command-note',
      commandId,
      note: { type: 'grok-host-tools', tools }
    })
  ),
  stamp: stamp(seq)
})

const context = (item: RecordEntry): FoldContext => ({
  incarnation,
  startByte: 0,
  anchorAt: byteOffset => ({
    incarnation,
    connection: (item.kind === 'bytes' ? item.connection : 'note') as
      | ConnectionId
      | 'note',
    dir: item.kind === 'bytes' ? item.dir : 'note',
    seq: item.stamp.seq,
    byteOffset
  })
})

const apply = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  item: RecordEntry
) => provider.agent.fold.apply(state, item, context(item))

const frame = (bytes: Uint8Array) =>
  JSON.parse(Buffer.from(bytes).toString()) as {
    id?: string
    method?: string
    params?: { mcpServers?: { env?: { name: string; value: string }[] }[] }
  }

const open = (
  tools: DeclaredToolSet,
  socketRoot: string | false = '/tmp/sockets'
) => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools,
    ...(socketRoot === false ? {} : { socketRoot })
  })
  let state = started.state
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  state = apply(state, entry(1, 'out', frame(initialize.bytes))).state
  const handshake = apply(
    state,
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  )
  const session = handshake.out.find(item => item.type === 'send')
  if (session?.type !== 'send') throw new Error('missing session')
  state = apply(handshake.state, entry(3, 'out', frame(session.bytes))).state
  const opened = apply(
    state,
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  )
  return { state: opened.state, out: opened.out, session: frame(session.bytes) }
}

const answer = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  sent: { type: string; bytes?: Uint8Array },
  seq: number,
  body: { result?: unknown; error?: unknown }
) => {
  if (sent.type !== 'send' || sent.bytes === undefined)
    throw new Error('missing update')
  const rpc = frame(sent.bytes)
  const written = apply(state, entry(seq, 'out', rpc))
  return {
    rpc,
    folded: apply(
      written.state,
      entry(seq + 1, 'in', { jsonrpc: '2.0', id: rpc.id, ...body })
    )
  }
}

test('a method-not-found answer is kept until the process is replaced', () => {
  const opened = open(declared('alpha'))
  const pending = changed(opened.state, betaId, declared('beta'), 10)
  const missing = answer(pending.state, pending.sent, 12, {
    error: { code: -32601, message: 'Method not found' }
  }).folded
  const command = `command/${promptA}/0`
  const prompted = apply(
    missing.state,
    entry(14, 'out', {
      jsonrpc: '2.0',
      id: command,
      method: 'session/prompt',
      params: {}
    })
  ).state
  const ended = apply(
    prompted,
    entry(15, 'in', {
      jsonrpc: '2.0',
      id: command,
      result: { stopReason: 'end_turn' }
    })
  ).out.find(item => item.type === 'turn-ended' && item.settled)
  if (ended?.type !== 'turn-ended' || !ended.settled)
    throw new Error('turn did not settle')
  expect(ended.body.liveTools).toBe(false)
  expect(ended.body.socket.selected).toMatchObject({ hash: 'alpha' })
  const { liveTools: marked, ...unmarked } = ended.body
  expect(marked).toBe(false)
  const base = {
    nodeBinary: process.execPath,
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    socketRoot: '/tmp/sockets'
  }
  const changes = (state: State) =>
    provider.agent.hostToolChanges?.({
      state,
      body: null,
      takeoverVersion: 2
    })
  const continued = provider.agent.fold.initial({
    ...base,
    mode: 'continue',
    tools: declared('gamma'),
    body: ended.body
  })
  expect(continued.state.liveTools).toBe(false)
  expect(changes(continued.state)).toBe('restart')
  const capable = provider.agent.fold.initial({
    ...base,
    mode: 'continue',
    tools: declared('alpha'),
    body: unmarked
  })
  expect(capable.state.liveTools).toBe(true)
  expect(changes(capable.state)).toBe('live-now')
  for (const started of [
    provider.agent.fold.initial({
      ...base,
      mode: 'new',
      tools: declared('alpha')
    }),
    provider.agent.fold.initial({
      ...base,
      mode: 'resume',
      tools: declared('gamma'),
      body: ended.body,
      resume: { vendorSessionId: 'vendor-1' }
    }),
    provider.agent.fold.initial({
      ...base,
      mode: 'fork',
      tools: declared('alpha'),
      source: { vendorSessionId: 'vendor-1' },
      point: { kind: 'latest' }
    })
  ]) {
    expect(started.state.liveTools).toBe(true)
    expect(changes(started.state)).toBe('live-now')
  }
})

test('a failed change rolls back across a takeover', () => {
  const alpha = declared('alpha')
  const beta = declared('beta')
  const gamma = declared('gamma')
  let state = open(alpha).state
  const recorded: RecordEntry[] = []
  const push = (item: RecordEntry) => {
    recorded.push(item)
    const stepped = apply(state, item)
    state = stepped.state
    return stepped.out
  }
  const command = (id: string) => `command/${id}/0`
  const settle = (id: string, seq: number) => {
    push(
      entry(seq, 'out', {
        jsonrpc: '2.0',
        id: command(id),
        method: 'session/prompt',
        params: {}
      })
    )
    return push(
      entry(seq + 1, 'in', {
        jsonrpc: '2.0',
        id: command(id),
        result: { stopReason: 'end_turn' }
      })
    )
  }
  const first = settle(promptA, 7).find(
    item => item.type === 'turn-ended' && item.settled
  )
  if (first?.type !== 'turn-ended' || !first.settled)
    throw new Error('first turn did not settle')
  const saved = first.body
  recorded.length = 0
  const sendChange = (id: string, tools: DeclaredToolSet, seq: number) => {
    const noted = push(note(seq, id, tools))
    const sent = noted.find(item => item.type === 'send')
    if (sent?.type !== 'send') throw new Error('missing change')
    const rpc = frame(sent.bytes)
    push(entry(seq + 1, 'out', rpc))
    return rpc
  }
  const replyChange = (
    id: string | undefined,
    seq: number,
    body: { result?: unknown; error?: unknown }
  ) => {
    const reply =
      body.result === undefined
        ? { jsonrpc: '2.0' as const, id, ...body }
        : recordedUpdate(id)
    return push(entry(seq, 'in', reply))
  }
  push(
    entry(9, 'out', {
      jsonrpc: '2.0',
      id: command(promptB),
      method: 'session/prompt',
      params: {}
    })
  )
  const pendingRpc = sendChange(betaId, beta, 10)
  const ended = push(
    entry(12, 'in', {
      jsonrpc: '2.0',
      id: command(promptB),
      result: { stopReason: 'end_turn' }
    })
  )
  expect(ended).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', settled: false })
  )
  expect(ended.some(item => item.type === 'turn-ended' && item.settled)).toBe(
    false
  )
  expect(pendingRpc.params?.mcpServers?.[0]?.env).toEqual([
    { name: 'HYPER_HOST_TOOLS', value: 'beta' }
  ])
  const pending = replyChange(pendingRpc.id, 13, {
    error: {
      code: -32602,
      message: 'Invalid params',
      data: 'unknown session id: session not-a-session is not loaded in this process; call session/load or session/resume first'
    }
  })
  expect(pending).toContainEqual(
    expect.objectContaining({
      type: 'host-tools-result',
      commandId: betaId,
      result: {
        kind: 'failed',
        failure: expect.objectContaining({
          code: 'host-tools-rejected',
          message:
            'Invalid params: unknown session id: session not-a-session is not loaded in this process; call session/load or session/resume first',
          raw: {
            code: -32602,
            message: 'Invalid params',
            data: 'unknown session id: session not-a-session is not loaded in this process; call session/load or session/resume first'
          }
        })
      }
    })
  )
  const called = push(
    entry(
      14,
      'in',
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'alpha', arguments: {} }
      },
      channel
    )
  )
  expect(called).toContainEqual(
    expect.objectContaining({ type: 'request-opened' })
  )
  expect(
    called.filter(
      item =>
        item.type === 'send' &&
        Buffer.from(item.bytes).toString().includes('Unknown tool')
    )
  ).toEqual([])
  const midway = recorded.slice()
  let taken = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: gamma,
    body: structuredClone(saved),
    socketRoot: '/tmp/sockets'
  }).state
  const between = midway.flatMap(item => {
    const stepped = provider.agent.fold.apply(taken, item, context(item))
    taken = stepped.state
    return stepped.out
  })
  expect(between).toContainEqual(
    expect.objectContaining({ type: 'request-opened' })
  )
  expect(taken.tools).toEqual(alpha)
  const applied = replyChange(sendChange(gammaId, gamma, 15).id, 17, {
    result: recordedUpdate().result
  })
  expect(applied).toContainEqual(
    expect.objectContaining({
      type: 'host-tools-result',
      commandId: gammaId,
      result: { kind: 'applied' }
    })
  )
  const silent = declared('delta')
  const refused = apply(
    state,
    note(18, '000000000000005-0123456789abcdef', silent)
  )
  const update = refused.out.find(item => item.type === 'send')
  if (update?.type !== 'send') throw new Error('missing silent change')
  const silentId = frame(update.bytes).id
  const silentFold = apply(
    apply(refused.state, entry(19, 'out', frame(update.bytes))).state,
    entry(20, 'in', {
      jsonrpc: '2.0',
      id: silentId,
      error: { code: -32603, message: 'internal error' }
    })
  )
  const silentOut = silentFold.out
  expect(silentFold.state.tools).toEqual(gamma)
  expect(silentOut).toContainEqual(
    expect.objectContaining({
      type: 'host-tools-result',
      result: {
        kind: 'failed',
        failure: expect.objectContaining({
          code: 'host-tools-rejected',
          message: 'Grok did not apply the tool change.',
          raw: { code: -32603, message: 'internal error' }
        })
      }
    })
  )
  let replay = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: gamma,
    body: structuredClone(saved),
    socketRoot: '/tmp/sockets'
  }).state
  const outputs = recorded.flatMap(item => {
    const stepped = provider.agent.fold.apply(replay, item, context(item))
    replay = stepped.state
    return stepped.out
  })
  expect(outputs).toContainEqual(
    expect.objectContaining({ type: 'request-opened' })
  )
  expect(
    outputs.filter(
      item =>
        item.type === 'send' &&
        Buffer.from(item.bytes).toString().includes('Unknown tool')
    )
  ).toEqual([])
  expect(replay.tools).toEqual(gamma)
})

test('an empty host list does not replace a same-named app server', () => {
  const tools = { name: 'app', hash: 'empty', tools: [] }
  const settings = {
    publicMcpServers: [
      { name: 'app', command: '/bin/true', args: [], env: null }
    ]
  }
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools,
    socketRoot: '/tmp/sockets'
  })
  let state = started.state
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  state = apply(state, entry(1, 'out', frame(initialize.bytes))).state
  const handshake = apply(
    state,
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  )
  const session = handshake.out.find(item => item.type === 'send')
  if (session?.type !== 'send') throw new Error('missing session')
  const rpc = frame(session.bytes)
  expect(rpc.params?.mcpServers).toEqual([
    {
      name: 'app',
      command: '/bin/true',
      args: [],
      env: []
    }
  ])
  expect(
    provider.agent.hostToolChanges?.({
      state: handshake.state,
      body: null,
      takeoverVersion: 2
    })
  ).toBe('restart')
})

const live = (tools: DeclaredToolSet) => open(tools).state

const changed = (
  state: ReturnType<typeof live>,
  id: string,
  tools: DeclaredToolSet,
  seq: number
) => {
  const noted = apply(state, note(seq, id, tools))
  const sent = noted.out.find(item => item.type === 'send')
  if (sent?.type !== 'send') throw new Error('missing change')
  return { state: noted.state, sent }
}

const call = (state: ReturnType<typeof live>, name: string, seq: number) =>
  apply(
    state,
    entry(
      seq,
      'in',
      {
        jsonrpc: '2.0',
        id: seq,
        method: 'tools/call',
        params: { name, arguments: {} }
      },
      channel
    )
  )

const listed = (state: ReturnType<typeof live>, seq: number) => {
  const sent = apply(
    state,
    entry(
      seq,
      'in',
      { jsonrpc: '2.0', id: seq, method: 'tools/list', params: {} },
      channel
    )
  ).out.find(item => item.type === 'send')
  if (sent?.type !== 'send') throw new Error('missing list')
  const body = JSON.parse(Buffer.from(sent.bytes).toString()) as {
    result?: { tools?: { name: string }[] }
  }
  return body.result?.tools?.map(tool => tool.name)
}

const opened = (out: readonly { type: string }[]) =>
  out.some(item => item.type === 'request-opened')

const receipt = (
  seq: number,
  id: string,
  outcome: 'written' | 'not-written' | 'partial'
): RecordEntry => ({
  kind: 'write-outcome',
  stamp: stamp(seq),
  opId: opId.send(incarnation, `tools/${id}`),
  attemptSeq: seq,
  outcome
})

test('a late call to the old tool follows the reply', () => {
  const pending = changed(live(declared('alpha')), betaId, declared('beta'), 10)
  expect(listed(pending.state, 11)).toEqual(['beta'])
  expect(opened(call(pending.state, 'alpha', 12).out)).toBe(true)
  const accepted = answer(pending.state, pending.sent, 13, {
    result: recordedUpdate().result
  }).folded.state
  const missed = call(accepted, 'alpha', 15)
  expect(opened(missed.out)).toBe(false)
  expect(
    missed.out.some(
      item =>
        item.type === 'send' &&
        Buffer.from(item.bytes).toString().includes('Unknown tool: alpha')
    )
  ).toBe(true)
  expect(opened(call(accepted, 'beta', 17).out)).toBe(true)
  const again = changed(live(declared('alpha')), betaId, declared('beta'), 10)
  const refused = answer(call(again.state, 'alpha', 18).state, again.sent, 19, {
    result: { result: { ok: false } }
  })
  expect(refused.folded.out).toContainEqual(
    expect.objectContaining({
      type: 'host-tools-result',
      result: {
        kind: 'failed',
        failure: expect.objectContaining({ raw: { result: { ok: false } } })
      }
    })
  )
  expect(refused.folded.state.tools.hash).toBe('alpha')
  expect(opened(call(refused.folded.state, 'alpha', 21).out)).toBe(true)
  expect(opened(call(refused.folded.state, 'beta', 22).out)).toBe(false)
})

test('a fully written change waits, and an older host restarts', () => {
  const command = `command/${promptA}/0`
  const prompted = apply(
    live(declared('alpha')),
    entry(7, 'out', {
      jsonrpc: '2.0',
      id: command,
      method: 'session/prompt',
      params: {}
    })
  ).state
  const pending = changed(prompted, betaId, declared('beta'), 10)
  const written = apply(pending.state, receipt(12, betaId, 'written'))
  expect(written.out.some(item => item.type === 'host-tools-result')).toBe(
    false
  )
  expect(written.state.toolChange?.tools.hash).toBe('beta')
  const ended = apply(
    written.state,
    entry(13, 'in', {
      jsonrpc: '2.0',
      id: command,
      result: { stopReason: 'end_turn' }
    })
  )
  expect(ended.out).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', settled: false })
  )
  expect(
    ended.out.some(item => item.type === 'turn-ended' && item.settled)
  ).toBe(false)
  expect(
    provider.agent.hostToolChanges?.({
      state: ended.state,
      body: null,
      takeoverVersion: 1
    })
  ).toBe('restart')
  const exited = apply(ended.state, {
    kind: 'exit',
    code: null,
    signal: null,
    stamp: stamp(14)
  })
  expect(exited.state.tools.hash).toBe('alpha')
  expect(exited.state.toolChange).toBeNull()
  expect(exited.out).toContainEqual(
    expect.objectContaining({
      type: 'host-tools-result',
      result: {
        kind: 'failed',
        failure: expect.objectContaining({
          message: 'Grok exited before it answered the tool change.'
        })
      }
    })
  )
})
