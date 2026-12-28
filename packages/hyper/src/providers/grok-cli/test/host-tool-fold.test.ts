import { expect, test } from 'vitest'
import type { DeclaredToolSet, SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { grok } from '../index.js'

const incarnation = 'tools' as Incarnation
const stdio = 'stdio#0' as ConnectionId
const toolsConnection = 'hyper-tools#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })

const declared = (name: string): DeclaredToolSet => ({
  name: 'app',
  hash: name,
  tools: [
    {
      name,
      description: `Return ${name}`,
      schemaVersion: 1,
      inputSchema: { type: 'object', properties: {} }
    }
  ]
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
      connection:
        item.kind === 'bytes' ? (item.connection as ConnectionId) : stdio,
      dir: item.kind === 'bytes' ? item.dir : 'note',
      seq: item.stamp.seq,
      byteOffset
    })
  })

const parseSend = (bytes: Uint8Array) =>
  JSON.parse(Buffer.from(bytes).toString('utf8')) as {
    method?: string
    params?: { mcpServers?: unknown }
    result?: { tools?: { name: string }[] }
  }

const listedNames = (
  state: ReturnType<typeof provider.agent.fold.initial>['state']
) => {
  const listed = apply(
    state,
    entry(
      20,
      'in',
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      toolsConnection
    )
  )
  const sent = listed.out.find(item => item.type === 'send')
  if (sent?.type !== 'send') throw new Error('missing tools/list')
  return parseSend(sent.bytes).result?.tools?.map(tool => tool.name)
}

test('a resume takes the new list and a continue keeps the saved one', () => {
  let { state, out } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: declared('alpha'),
    socketRoot: '/tmp/sockets'
  })
  const initialize = out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  state = apply(state, entry(1, 'out', parseSend(initialize.bytes))).state
  const handshake = apply(
    state,
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  )
  const session = handshake.out.find(item => item.type === 'send')
  if (session?.type !== 'send') throw new Error('missing session/new')
  state = apply(
    handshake.state,
    entry(3, 'out', parseSend(session.bytes))
  ).state
  state = apply(
    state,
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  ).state
  state = apply(
    state,
    entry(5, 'out', {
      jsonrpc: '2.0',
      id: 'command/turn/0',
      method: 'session/prompt',
      params: { prompt: [{ type: 'text', text: 'Hi' }] }
    })
  ).state
  const settled = apply(
    state,
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 'command/turn/0',
      result: { stopReason: 'end_turn' }
    })
  )
  const ended = settled.out.find(item => item.type === 'turn-ended')
  if (ended?.type !== 'turn-ended' || !ended.settled)
    throw new Error('the turn did not settle')
  expect(ended.body.socket.selected?.tools.map(tool => tool.name)).toEqual([
    'alpha'
  ])

  const resume = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/work',
    body: ended.body,
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: declared('beta'),
    resume: { vendorSessionId: 'vendor-1' },
    socketRoot: '/tmp/sockets'
  })
  const resumeInit = resume.out.find(item => item.type === 'send')
  if (resumeInit?.type !== 'send') throw new Error('missing resume initialize')
  const resumed = apply(
    resume.state,
    entry(7, 'out', parseSend(resumeInit.bytes))
  )
  const opened = apply(
    resumed.state,
    entry(8, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  )
  const resumeSend = opened.out.find(item => item.type === 'send')
  if (resumeSend?.type !== 'send') throw new Error('missing session/resume')
  const resumeFrame = parseSend(resumeSend.bytes)
  expect(resumeFrame.method).toBe('session/resume')
  expect(JSON.stringify(resumeFrame)).not.toContain('alpha')
  const resumeState = apply(opened.state, entry(9, 'out', resumeFrame)).state
  expect(listedNames(resumeState)).toEqual(['beta'])

  const continued = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    body: ended.body,
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: declared('beta'),
    socketRoot: '/tmp/sockets'
  })
  expect(listedNames(continued.state)).toEqual(['alpha'])
})
