import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/** A message sent while a turn runs: steered as a second prompt where agy takes one, otherwise reported unsupported. */

const incarnation = 'steer' as Incarnation
const connection = 'stdio#0' as ConnectionId
const settings = { model: 'gemini-4-carbon', settings: { effort: 'medium' } }

const fold = (
  provider: Provider<unknown, Body>,
  state: unknown,
  list: readonly unknown[],
  seq: number,
  dir: 'in' | 'out' = 'in'
) => {
  const entry: RecordEntry = {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(list.map(item => `${JSON.stringify(item)}\n`).join('')),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
  return provider.agent.fold.apply(state as never, entry, ctx) as {
    state: unknown
    out: FoldOutput<Body>[]
  }
}

/** A provider reporting `version`, with one turn open on `c1`. */
const running = (version: unknown) => {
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
  state = fold(
    provider,
    state,
    [
      {
        jsonrpc: '2.0',
        id: 'initialize',
        result: version === undefined ? {} : { agentInfo: { version } }
      }
    ],
    1
  ).state
  state = fold(
    provider,
    state,
    [{ jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }],
    2
  ).state
  state = fold(
    provider,
    state,
    [{ jsonrpc: '2.0', id: 'session/set_model', result: {} }],
    3
  ).state
  state = fold(
    provider,
    state,
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    4,
    'out'
  ).state
  return { provider, state }
}

const steerNote = (outcome: string, commandId: string) => ({
  kind: 'note',
  opId: 'n',
  bytes: Buffer.from(
    JSON.stringify({
      type: 'command-note',
      commandId,
      note: { type: 'antigravity-steer', commandId, outcome }
    })
  ),
  stamp: { seq: 9, wallMs: 9, monoMs: 9, formatVersion: 1 }
})

test("a steer is sent as a second prompt whatever agy's version, and a refusal is reported missed", () => {
  for (const version of ['1.4.9', undefined]) {
    const { provider, state } = running(version)
    const sent = provider.agent.driver.encode(
      state as never,
      { type: 'steer', text: 'more' },
      's1'
    ) as readonly { bytes?: Uint8Array; note?: unknown }[]
    expect(sent[0]?.note).toBeUndefined()
    expect(JSON.parse(Buffer.from(sent[0]!.bytes!).toString())).toMatchObject({
      method: 'session/prompt',
      id: 'command/s1/0'
    })
  }
  const { provider, state } = running('1.6.0')
  const entry = steerNote('missed', 's1') as unknown as RecordEntry
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: b => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq: 9,
      byteOffset: b
    })
  }
  const out = provider.agent.fold.apply(state as never, entry, ctx)
    .out as FoldOutput<Body>[]
  expect(out).toContainEqual({
    type: 'steer-result',
    commandId: 's1',
    outcome: 'missed'
  })
})

test('a steer agy refuses after taking it is not sent again: its error ends the turn failed', () => {
  const { provider, state } = running('1.6.0')
  const steered = fold(
    provider,
    state,
    [
      {
        jsonrpc: '2.0',
        id: 'command/s2/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    20,
    'out'
  )
  // The write is the acceptance: it was reported on the write, not on a reply.
  expect(steered.out).toContainEqual({
    type: 'steer-result',
    commandId: 's2',
    outcome: 'accepted'
  })
  const refused = fold(
    provider,
    steered.state,
    [
      {
        jsonrpc: '2.0',
        id: 'command/s2/0',
        error: { code: -32000, message: 'busy' }
      }
    ],
    21
  )
  expect(
    refused.out.some(
      item => item.type === 'steer-result' && item.outcome === 'missed'
    )
  ).toBe(false)
  const ended = fold(
    provider,
    refused.state,
    [
      { jsonrpc: '2.0', id: 'command/c1/0', result: { stopReason: 'end_turn' } }
    ],
    22
  )
  expect(ended.out).toContainEqual(
    expect.objectContaining({
      type: 'turn-ended',
      settled: true
    })
  )
  expect(JSON.stringify(ended.out)).toContain('busy')
})

test('the outbound steer itself confirms delivery before the original turn ends', () => {
  const { provider, state } = running('1.6.0')
  const written = fold(
    provider,
    state,
    [
      {
        jsonrpc: '2.0',
        id: 'command/s2/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    20,
    'out'
  )
  expect(written.out).toContainEqual({
    type: 'steer-result',
    commandId: 's2',
    outcome: 'accepted'
  })
  expect(written.out).toContainEqual({
    type: 'steer-delivered',
    commandId: 's2'
  })
  const ended = fold(
    provider,
    written.state,
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        result: { stopReason: 'cancelled' }
      }
    ],
    21
  )
  expect(
    ended.out.some(
      item => item.type === 'steer-result' && item.outcome === 'missed'
    )
  ).toBe(false)
})
