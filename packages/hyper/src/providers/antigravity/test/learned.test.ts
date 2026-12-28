import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/**
 * What agy confirmed at startup (its version, and the plan it runs) is kept
 * in the saved body, so a replaced host that continues from it knows them.
 */

const incarnation = 'learned' as Incarnation
const connection = 'stdio#0' as ConnectionId
const settings = {
  model: 'gemini-4-carbon',
  settings: {
    effort: 'medium',
    permission: 'accept-edits',
    interaction: 'default'
  }
}

const bytes = (
  seq: number,
  dir: 'in' | 'out',
  frame: unknown
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
})

const apply = (
  provider: Provider<unknown, Body>,
  state: unknown,
  seq: number,
  dir: 'in' | 'out',
  frame: unknown
) => {
  const step = bytes(seq, dir, frame)
  return provider.agent.fold.apply(state as never, step.entry, step.ctx) as {
    state: unknown
    out: FoldOutput<Body>[]
  }
}

const continueFrom = (provider: Provider<unknown, Body>, body: Body) =>
  provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' },
    body
  }).state

/** A settled turn A on agy 1.6.0; returns the body saved at its end. */
const settledA = () => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  let state: unknown = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  }).state
  const outs: FoldOutput<Body>[] = []
  const steps: [number, 'in' | 'out', unknown][] = [
    [
      1,
      'in',
      {
        jsonrpc: '2.0',
        id: 'initialize',
        result: { agentInfo: { version: '1.6.0' } }
      }
    ],
    [
      2,
      'in',
      { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }
    ],
    [3, 'in', { jsonrpc: '2.0', id: 'session/set_model', result: {} }],
    [4, 'in', { jsonrpc: '2.0', id: 'session/set_mode', result: {} }],
    [
      5,
      'out',
      {
        jsonrpc: '2.0',
        id: 'command/a/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    [
      6,
      'in',
      { jsonrpc: '2.0', id: 'command/a/0', result: { stopReason: 'end_turn' } }
    ]
  ]
  for (const [seq, dir, frame] of steps) {
    const next = apply(provider, state, seq, dir, frame)
    state = next.state
    outs.push(...next.out)
  }
  const body = (
    outs.find(
      item =>
        item.type === 'turn-ended' && (item as { settled: boolean }).settled
    ) as unknown as { body: Body }
  ).body
  return { provider, body }
}

test('a replaced host on a version that steers sends the message as a second prompt, interrupting nothing', () => {
  const { provider, body } = settledA()
  let state: unknown = continueFrom(provider, body)
  // Turn B is open when the host is replaced: its prompt is replayed from the record.
  state = apply(provider, state, 20, 'out', {
    jsonrpc: '2.0',
    id: 'command/b/0',
    method: 'session/prompt',
    params: {}
  }).state
  const sent = provider.agent.driver.encode(
    state as never,
    { type: 'steer', text: 'more' },
    's'
  ) as readonly { bytes?: Uint8Array; note?: unknown }[]
  expect(sent[0]?.note).toBeUndefined()
  expect(JSON.parse(Buffer.from(sent[0]!.bytes!).toString())).toMatchObject({
    method: 'session/prompt',
    id: 'command/s/0'
  })
})

test('a replaced host knows the plan agy confirmed, so a change to the same model sends nothing', () => {
  const { provider, body } = settledA()
  const state = continueFrom(provider, body)
  const note: RecordEntry = {
    kind: 'note',
    opId: 'n',
    bytes: Buffer.from(
      JSON.stringify({
        type: 'command-note',
        commandId: 'same',
        note: { type: 'antigravity-settings', settings }
      })
    ),
    stamp: { seq: 30, wallMs: 30, monoMs: 30, formatVersion: 1 }
  } as RecordEntry
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: b => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq: 30,
      byteOffset: b
    })
  }
  const out = provider.agent.fold.apply(state as never, note, ctx).out
  expect(out.some(item => item.type === 'send')).toBe(false)
  expect(out).toContainEqual({
    type: 'settings-result',
    commandId: 'same',
    result: expect.objectContaining({ kind: 'applied' })
  })
})
