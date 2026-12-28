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

const resumeReply = (body: Record<string, unknown>) => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/work',
    body: null,
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    resume: { vendorSessionId: 'vendor-1' }
  })
  state = apply(
    state,
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'initialize',
      method: 'initialize',
      params: {}
    })
  ).state
  const handshake = apply(
    state,
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  )
  const send = handshake.out.find(item => item.type === 'send')
  if (send?.type !== 'send') throw new Error('missing session/resume')
  state = apply(
    handshake.state,
    entry(3, 'out', JSON.parse(Buffer.from(send.bytes).toString()))
  ).state
  return apply(
    state,
    entry(4, 'in', { jsonrpc: '2.0', id: 'session', ...body })
  ).out
}

const loadReply = (body: Record<string, unknown>) => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/work',
    body: null,
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    resume: { vendorSessionId: 'vendor-1' }
  })
  state = apply(
    state,
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'load',
      method: 'session/load',
      params: { sessionId: 'vendor-1', cwd: '/work' }
    })
  ).state
  return apply(state, entry(2, 'in', { jsonrpc: '2.0', id: 'load', ...body }))
    .out
}

const missingFolder = {
  models: { currentModelId: 'grok-4.7' },
  configOptions: [],
  _meta: {
    sessionId: 'vendor-1',
    codebaseIndexed: [],
    'x.ai/sessionConfig': { options: [] },
    'x.ai/sessionDetail': {
      sessionId: 'vendor-1',
      kind: 'build',
      cwd: '/work',
      currentModelId: 'grok-4.7'
    },
    'x.ai/memoryNotesWritable': false,
    'x.ai/session/turnCount': 0
  }
}

test('a missing working directory resumes and is not missing', () => {
  for (const out of [
    resumeReply({ result: missingFolder }),
    loadReply({ result: missingFolder })
  ]) {
    expect(out).toContainEqual({
      type: 'vendor-session',
      resume: { vendorSessionId: 'vendor-1' }
    })
    expect(out).toContainEqual({
      type: 'resume-status',
      status: 'confirmed'
    })
    expect(out.some(item => item.type === 'problem')).toBe(false)
  }
})
