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

// Grok 1.0.116's folder-trust question, as it sent it while session/new ran.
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

const trustRequest = {
  jsonrpc: '2.0',
  id: 0,
  method: '_x.ai/folder_trust/request',
  params: {
    sessionId: 'vendor-1',
    cwd: '/work',
    workspace: '/work',
    configKinds: ['mcp', 'instructions', 'skills', 'home_hooks']
  }
}

const opened = () => {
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
  const init = JSON.parse(Buffer.from(initialize.bytes).toString())
  feed('out', init)
  feed('in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  feed('out', {
    jsonrpc: '2.0',
    id: 'session',
    method: 'session/new',
    params: {}
  })
  // The question comes while the session opens, before its reply.
  feed('in', trustRequest)
  feed('in', {
    jsonrpc: '2.0',
    id: 'session',
    result: { sessionId: 'vendor-1' }
  })
  return { init, outs, state: () => state, feed }
}

test('Grok asks only after the opt-in, and the question is a non-blocking approval', () => {
  const grok = opened()
  expect(grok.init.params.clientCapabilities._meta['x.ai/folderTrust']).toEqual(
    {
      interactive: true
    }
  )
  const request = grok.outs.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened' || request.what.kind !== 'approval')
    throw new Error('no approval')
  expect(request.what.origin).toEqual({
    turnId: null,
    helperId: null,
    caller: null
  })
  expect(request.what.subject).toEqual({
    type: 'approval.requested',
    blocking: false,
    subject: {
      kind: 'folder-trust',
      folder: '/work',
      gates: ['mcp', 'instructions', 'skills', 'home_hooks']
    },
    choices: [
      {
        id: 'trust',
        origin: 'protocol',
        effect: 'approve',
        scope: 'saved',
        remembers: '/work'
      },
      { id: 'decline', origin: 'protocol', effect: 'decline', scope: 'once' }
    ],
    request: trustRequest
  })
})

test.each([
  ['trust', 'trust'],
  ['decline', 'declined']
])('%s answers Grok with outcome %s', (choiceId, outcome) => {
  const grok = opened()
  const request = grok.outs.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened') throw new Error('no approval')
  const encoded = provider.agent.driver.encode(
    grok.state(),
    { type: 'answer', request: request.request, answer: choiceId },
    'a1'
  )
  if (!Array.isArray(encoded)) throw new Error('refused')
  expect(JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString())).toEqual({
    jsonrpc: '2.0',
    id: 0,
    result: { outcome }
  })
})

test('a turn does not close the question, and another choice is refused', () => {
  const grok = opened()
  const request = grok.outs.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened') throw new Error('no approval')
  grok.feed('out', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    method: 'session/prompt',
    params: { sessionId: 'vendor-1', prompt: [] }
  })
  grok.feed('in', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    result: { stopReason: 'end_turn' }
  })
  expect(
    grok.outs.some(
      item => item.type === 'request-closed' && item.request === request.request
    )
  ).toBe(false)
  expect(
    provider.agent.driver.encode(
      grok.state(),
      { type: 'answer', request: request.request, answer: 'allow-once' },
      'a2'
    )
  ).toMatchObject({ refused: { kind: 'invalid-request' } })
})

test('turns settle with the question open, which the body carries back on a takeover', () => {
  const grok = opened()
  const request = grok.outs.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened') throw new Error('no approval')
  const settled: Body[] = []
  for (const id of ['c1', 'c2', 'c3']) {
    const before = grok.outs.length
    grok.feed('out', {
      jsonrpc: '2.0',
      id: `command/${id}/0`,
      method: 'session/prompt',
      params: { sessionId: 'vendor-1', prompt: [] }
    })
    grok.feed('in', {
      jsonrpc: '2.0',
      id: `command/${id}/0`,
      result: { stopReason: 'end_turn' }
    })
    // The boundary moves at each turn's end, with the question saved.
    const end = grok.outs
      .slice(before)
      .find(item => item.type === 'turn-ended' && item.settled === true)
    if (end?.type !== 'turn-ended' || end.settled !== true)
      throw new Error(`${id} did not settle`)
    settled.push(end.body)
  }
  for (const body of settled)
    expect(body.folderTrust).toMatchObject({
      request: request.request,
      vendorId: 0,
      folder: '/work',
      gates: ['mcp', 'instructions', 'skills', 'home_hooks']
    })
  const taken = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: settled.at(-1) as Body
  } as never)
  const reopened = taken.out.find(item => item.type === 'request-opened')
  expect(reopened).toEqual(request)
  const encoded = provider.agent.driver.encode(
    taken.state,
    { type: 'answer', request: request.request, answer: 'decline' },
    'a3'
  )
  if (!Array.isArray(encoded)) throw new Error('refused')
  expect(JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString())).toEqual({
    jsonrpc: '2.0',
    id: 0,
    result: { outcome: 'declined' }
  })
})

test('an answered question is not saved in the next body', () => {
  const grok = opened()
  const request = grok.outs.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened') throw new Error('no approval')
  const encoded = provider.agent.driver.encode(
    grok.state(),
    { type: 'answer', request: request.request, answer: 'decline' },
    'a4'
  )
  if (!Array.isArray(encoded)) throw new Error('refused')
  grok.feed('out', JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString()))
  const before = grok.outs.length
  grok.feed('out', {
    jsonrpc: '2.0',
    id: 'command/c9/0',
    method: 'session/prompt',
    params: { sessionId: 'vendor-1', prompt: [] }
  })
  grok.feed('in', {
    jsonrpc: '2.0',
    id: 'command/c9/0',
    result: { stopReason: 'end_turn' }
  })
  const end = grok.outs
    .slice(before)
    .find(item => item.type === 'turn-ended' && item.settled === true)
  if (end?.type !== 'turn-ended' || end.settled !== true)
    throw new Error('no settle')
  expect(end.body.folderTrust).toBeUndefined()
})
