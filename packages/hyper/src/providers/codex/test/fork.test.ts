import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'fork-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
function feed(
  provider: ReturnType<typeof codex>,
  state: ReturnType<
    ReturnType<typeof codex>['agent']['fold']['initial']
  >['state'],
  frame: unknown,
  dir: 'in' | 'out',
  seq: number
) {
  const entry: RecordEntry = {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
  return provider.agent.fold.apply(state, entry, ctx).out
}

test.each([
  [{ kind: 'latest' }, false, undefined],
  [{ kind: 'through-turn', turnId: 'vendor-turn' }, false, 'vendor-turn']
] as const)('fork encodes %j with ephemeral=%s and correlates its response', (point, ephemeral, lastTurnId) => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: {
      thread: 'parent',
      settings: {
        folder: '/tmp',
        model: 'gpt-6.1-terra',
        sandbox: 'read-only',
        approvalPolicy: 'untrusted',
        appendSystemPrompt: 'small',
        effort: 'high',
        serviceTier: 'fast',
        config: { legacy_option: 'yes' },
        vendorTools: { helpers: 'off' },
        publicMcpServers: [
          { name: 'app', command: 'test', args: [], env: null }
        ],
        harnessOptions: { codex: { review_model: 'reviewer' } }
      }
    }
  })
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'fork', point, ephemeral },
    'fork/op'
  )
  if (!Array.isArray(encoded)) throw new Error('fork refused')
  const written = encoded[0]?.bytes
  if (written === undefined) throw new Error('fork did not write a frame')
  const frame = JSON.parse(Buffer.from(written).toString())
  expect(Buffer.from(written).toString()).toBe(
    `${JSON.stringify({
      id: 'command/fork/op/0',
      method: 'thread/fork',
      params: {
        threadId: 'parent',
        ...(lastTurnId === undefined ? {} : { lastTurnId }),
        ephemeral,
        excludeTurns: true,
        cwd: '/tmp',
        model: 'gpt-6.1-terra',
        approvalPolicy: 'untrusted',
        sandbox: 'read-only',
        config: {
          review_model: 'reviewer',
          legacy_option: 'yes',
          model_reasoning_effort: 'high'
        },
        serviceTier: 'fast',
        developerInstructions: 'small'
      }
    })}\n`
  )
  expect(frame).toMatchObject({
    id: 'command/fork/op/0',
    method: 'thread/fork',
    params: {
      threadId: 'parent',
      ephemeral,
      excludeTurns: true,
      cwd: '/tmp',
      model: 'gpt-6.1-terra',
      sandbox: 'read-only',
      approvalPolicy: 'untrusted',
      developerInstructions: 'small',
      config: {
        review_model: 'reviewer',
        legacy_option: 'yes',
        model_reasoning_effort: 'high'
      },
      serviceTier: 'fast'
    }
  })
  expect(frame.params.lastTurnId).toBe(lastTurnId)
  feed(provider, state, frame, 'out', 0)
  expect(
    feed(
      provider,
      state,
      { id: frame.id, result: { thread: { id: 'child', ephemeral } } },
      'in',
      1
    )
  ).toContainEqual({
    type: 'fork-result',
    commandId: 'fork/op',
    result: { resume: { vendorSessionId: 'child', extra: { ephemeral } } }
  })
})

test('fork refuses an active turn and reports a vendor error without a child', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'parent', settings: {} }
  })
  feed(
    provider,
    state,
    {
      method: 'turn/started',
      params: { threadId: 'parent', turn: { id: 'turn' } }
    },
    'in',
    0
  )
  expect(
    provider.agent.driver.encode(
      state,
      { type: 'fork', point: { kind: 'latest' }, ephemeral: false },
      'op'
    )
  ).toHaveProperty('refused')
  feed(
    provider,
    state,
    {
      method: 'turn/completed',
      params: { threadId: 'parent', turn: { id: 'turn', status: 'completed' } }
    },
    'in',
    1
  )
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'fork', point: { kind: 'latest' }, ephemeral: false },
    'op'
  )
  if (!Array.isArray(encoded)) throw new Error('fork refused')
  const frame = JSON.parse(Buffer.from(encoded[0]!.bytes).toString())
  feed(provider, state, frame, 'out', 2)
  expect(
    feed(
      provider,
      state,
      { id: frame.id, error: { message: 'failed' } },
      'in',
      3
    )
  ).toContainEqual({
    type: 'fork-result',
    commandId: 'op',
    result: {
      refused: {
        code: 'fork-failed',
        message: 'failed',
        kind: 'other',
        provider: 'codex',
        sessionId: 'session',
        raw: { message: 'failed' }
      }
    }
  })
})
