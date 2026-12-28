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

const sent = (state: ReturnType<typeof markedSession>, commandId: string) => {
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'fork', point: { kind: 'latest' }, ephemeral: false },
    commandId
  )
  if (!Array.isArray(encoded)) throw new Error('expected a fork send')
  const frame = JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString())
  return { encoded, frame }
}

const vendorTurn = (state: ReturnType<typeof markedSession>, seq: number) => {
  const queue = apply(
    state,
    entry(seq, 'in', {
      jsonrpc: '2.0',
      method: '_x.ai/queue/changed',
      params: { sessionId: 'vendor-1', runningPromptId: 'own-1' }
    })
  )
  const spoken = apply(
    queue.state,
    entry(seq + 1, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        _meta: { promptId: 'own-1' },
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hello' }
        }
      }
    })
  )
  return apply(
    spoken.state,
    entry(seq + 2, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        _meta: { promptId: 'own-1' },
        update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }
      }
    })
  )
}

const markedSession = () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  let state = apply(
    started.state,
    entry(1, 'out', JSON.parse(Buffer.from(initialize.bytes).toString()))
  ).state
  const opened = apply(
    state,
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  )
  const sessionSend = opened.out.find(item => item.type === 'send')
  if (sessionSend?.type !== 'send') throw new Error('missing session/new')
  state = apply(
    opened.state,
    entry(3, 'out', JSON.parse(Buffer.from(sessionSend.bytes).toString()))
  ).state
  return apply(
    state,
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  ).state
}

test('a fork reply after a saved vendor turn is read once, and other ids are not', () => {
  const open = markedSession()
  const { frame, encoded } = sent(open, 'fork/create/live')
  expect(frame.id).toBe('fork/fork/create/live')
  const bytes = encoded[0]?.bytes
  if (bytes === undefined) throw new Error('expected fork bytes')
  const sentFork = apply(
    open,
    entry(5, 'out', JSON.parse(Buffer.from(bytes).toString()))
  ).state
  const ended = vendorTurn(sentFork, 6)
  const saved = ended.out.find(
    item => item.type === 'turn-ended' && item.settled
  )
  if (saved?.type !== 'turn-ended' || !saved.settled)
    throw new Error('the vendor turn did not settle')
  expect(saved.body).not.toHaveProperty('forkAnswers')
  const replaced = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: saved.body
  })
  expect(replaced.state.rpc).toEqual({})
  const reply = {
    jsonrpc: '2.0',
    id: 'fork/fork/create/live',
    result: { newSessionId: 'child-1' }
  }
  const first = apply(replaced.state, entry(9, 'in', reply))
  expect(first.out).toContainEqual({
    type: 'fork-result',
    commandId: 'fork/create/live',
    result: { resume: { vendorSessionId: 'child-1' } }
  })
  const second = apply(first.state, entry(10, 'in', reply))
  expect(second.out.filter(item => item.type === 'fork-result')).toEqual([])
  const host = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: saved.body
  }).state
  const others = [
    'command/fork-1/0',
    'session',
    'initialize',
    'session/set_model',
    'fork/'
  ]
  for (const [index, id] of others.entries()) {
    const out = apply(
      host,
      entry(11 + index, 'in', {
        jsonrpc: '2.0',
        id,
        result: { newSessionId: 'child-x' }
      })
    ).out
    expect(out.filter(item => item.type === 'fork-result')).toEqual([])
  }
  const slashed = apply(
    host,
    entry(20, 'in', {
      jsonrpc: '2.0',
      id: 'fork/a/b',
      result: { newSessionId: 'child-x' }
    })
  )
  expect(slashed.out).toContainEqual({
    type: 'fork-result',
    commandId: 'a/b',
    result: { resume: { vendorSessionId: 'child-x' } }
  })
  const request = apply(
    provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/work',
      sessionId: 'live' as SessionId,
      incarnation,
      settings: {},
      tools: { tools: [], hash: '' },
      body: saved.body
    }).state,
    entry(21, 'in', {
      jsonrpc: '2.0',
      id: 'fork/fork/create/live',
      method: '_x.ai/session/fork',
      params: {},
      result: { newSessionId: 'child-y' }
    })
  )
  expect(request.out.filter(item => item.type === 'fork-result')).toEqual([])
})

const echo = (seq: number, index: number, synthetic = false) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'words' },
        _meta: {
          modelId: 'grok-4.5',
          promptIndex: index,
          ...(synthetic ? { syntheticPrompt: true } : {})
        }
      }
    }
  })

const queue = (seq: number, running: string | null) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: 'vendor-1',
      entries: [],
      ...(running === null ? {} : { runningPromptId: running })
    }
  })

const promptTurn = (
  state: ReturnType<typeof markedSession>,
  seq: number,
  commandId: string,
  vendorPrompt: string,
  index: number
) => {
  for (const item of [
    entry(seq, 'out', {
      jsonrpc: '2.0',
      id: `command/${commandId}/0`,
      method: 'session/prompt',
      params: { sessionId: 'vendor-1', prompt: [] }
    }),
    queue(seq + 1, vendorPrompt),
    echo(seq + 2, index),
    entry(seq + 3, 'in', {
      jsonrpc: '2.0',
      id: `command/${commandId}/0`,
      result: { stopReason: 'end_turn' }
    }),
    queue(seq + 4, null)
  ])
    state = apply(state, item).state
  return state
}

test('Grok’s echoed prompt number lets a fork stop after an earlier turn', () => {
  let state = promptTurn(markedSession(), 10, 'c1', 'p-1', 0)
  state = promptTurn(state, 20, 'c2', 'p-2', 1)
  // A helper's wake-up is a turn Grok started, numbered like the others.
  state = apply(state, queue(30, 'subagent-completed-child-1')).state
  state = apply(state, echo(31, 2, true)).state
  state = apply(
    state,
    entry(32, 'in', {
      jsonrpc: '2.0',
      method: '_x.ai/session_notification',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'turn_completed',
          prompt_id: 'subagent-completed-child-1',
          stop_reason: 'end_turn'
        }
      }
    })
  ).state
  state = apply(state, queue(33, null)).state
  expect(state.promptIndexes).toEqual({
    c1: 0,
    c2: 1,
    'subagent-completed-child-1': 2
  })

  const encoded = provider.agent.driver.encode(
    state,
    {
      type: 'fork',
      point: { kind: 'through-turn', turnId: 'c1' },
      ephemeral: false
    },
    'f1'
  )
  if (!Array.isArray(encoded)) throw new Error('expected a fork send')
  expect(
    JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString()).params
  ).toEqual({
    sourceSessionId: 'vendor-1',
    sourceCwd: '/work',
    newCwd: '/work',
    targetPromptIndex: 0
  })

  const unknown = provider.agent.driver.encode(
    state,
    {
      type: 'fork',
      point: { kind: 'through-turn', turnId: 'never-numbered' },
      ephemeral: false
    },
    'f2'
  )
  expect(unknown).toMatchObject({
    refused: { kind: 'unsupported-by-provider', capability: 'fork' }
  })
})

test('the initialize asks Grok to echo prompts', () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  expect(
    JSON.parse(Buffer.from(initialize.bytes).toString()).params
      .clientCapabilities
  ).toEqual({
    _meta: {
      'x.ai/userMessageEcho': true,
      'x.ai/folderTrust': { interactive: true }
    }
  })
})

test('the prompt numbers are saved with the turn and come back on resume', () => {
  let state = markedSession()
  const outs: unknown[] = []
  for (const item of [
    entry(10, 'out', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      method: 'session/prompt',
      params: { sessionId: 'vendor-1', prompt: [] }
    }),
    queue(11, 'p-1'),
    echo(12, 4),
    entry(13, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn' }
    })
  ]) {
    const next = apply(state, item)
    outs.push(...next.out)
    state = next.state
  }
  const ended = outs.find(
    (item): item is { type: 'turn-ended'; settled: true; body: unknown } =>
      (item as { type?: string }).type === 'turn-ended' &&
      (item as { settled?: boolean }).settled === true
  )
  expect(ended?.body).toMatchObject({ promptIndexes: { c1: 4 } })
  const resumed = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    resume: { vendorSessionId: 'vendor-1' } as never,
    body: ended?.body as never
  })
  expect(resumed.state.promptIndexes).toEqual({ c1: 4 })
})
