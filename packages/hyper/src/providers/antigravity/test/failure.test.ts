import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { logEntrySchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { antigravity } from '../index.js'

/**
 * How a turn ends and how agy's own failures are named: the shared kinds,
 * agy's words kept, and `other` only for what nothing else recognises.
 */

const incarnation = 'failure' as Incarnation
const connection = 'stdio#0' as ConnectionId
const settings = { model: 'gemini-4-carbon', settings: { effort: 'medium' } }
const RESET_MS = 14 * 3_600_000 + 42 * 60_000 + 25_000
const QUOTA_TEXT =
  'Quota pool exhausted. Contact your administrator to enable overages. Resets in 14h42m25s.'

const frames = (
  dir: 'in' | 'out',
  list: readonly unknown[],
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(list.map(item => `${JSON.stringify(item)}\n`).join('')),
    stamp: { seq, wallMs: seq * 1000, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
})

/** A provider with one prompt sent as turn `c1`. */
const running = () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  })
  for (const [seq, frame] of [
    [1, { jsonrpc: '2.0', id: 'initialize', result: {} }],
    [2, { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }],
    [3, { jsonrpc: '2.0', id: 'session/set_model', result: {} }]
  ] as const) {
    const step = frames('in', [frame], seq)
    state = provider.agent.fold.apply(state, step.entry, step.ctx).state
  }
  const sent = frames(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    4
  )
  state = provider.agent.fold.apply(state, sent.entry, sent.ctx).state
  return { provider, state }
}

const ended = (out: readonly unknown[]) =>
  out.find(
    item =>
      (item as { type?: string }).type === 'event' &&
      (item as { event: { type: string } }).event.type === 'turn.completed'
  ) as { event: Record<string, unknown> } | undefined

test('agy refusing sign-in is signed-out, with its own words', () => {
  const { provider, state } = running()
  const refused = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        error: { code: -32000, message: 'Authentication required' }
      }
    ],
    10
  )
  const out = provider.agent.fold.apply(state, refused.entry, refused.ctx).out
  expect(ended(out)?.event).toMatchObject({
    outcome: 'failed',
    error: 'Authentication required',
    failure: {
      kind: 'signed-out',
      resetsAt: null,
      message: 'Authentication required'
    }
  })
})

test("agy's quota refusal is limit-reached, with the reset it names counted from when it arrived", () => {
  const { provider, state } = running()
  const refused = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        error: { code: 429, message: QUOTA_TEXT }
      }
    ],
    10
  )
  const out = provider.agent.fold.apply(state, refused.entry, refused.ctx).out
  expect(ended(out)?.event).toMatchObject({
    outcome: 'failed',
    failure: {
      kind: 'limit-reached',
      resetsAt: 10 * 1000 + RESET_MS,
      message: QUOTA_TEXT,
      vendorCode: 429
    }
  })
})

const quotaFrames = JSON.parse(
  readFileSync(new URL('./fixtures/quota-end.json', import.meta.url), 'utf8')
) as [{ params: { update: { content: { text: string } } } }, unknown]

test('recorded quota text followed by end_turn is one limit failure', () => {
  const { provider, state } = running()
  const shown = frames('in', [quotaFrames[0]], 10)
  const first = provider.agent.fold.apply(state, shown.entry, shown.ctx)
  expect(ended(first.out)).toBeUndefined()
  const end = frames('in', [quotaFrames[1]], 11)
  const result = provider.agent.fold.apply(first.state, end.entry, end.ctx)
  expect(ended(result.out)?.event).toMatchObject({
    outcome: 'failed',
    failure: {
      kind: 'limit-reached',
      message: quotaFrames[0].params.update.content.text
    }
  })
})

test("an error with no kind we know is other, with agy's words kept", () => {
  const { provider, state } = running()
  const refused = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        error: {
          code: -32603,
          message: 'Something new happened.',
          data: { next: null },
          extra: ['vendor']
        }
      }
    ],
    10
  )
  const completed = ended(
    provider.agent.fold.apply(state, refused.entry, refused.ctx).out
  )
  expect(
    logEntrySchema.parse({
      ...completed?.event,
      id: 'failure-entry',
      formatVersion: 1,
      at: 10_000,
      sessionId: 'live'
    })
  ).toMatchObject({
    failure: {
      kind: 'other',
      message: 'Something new happened.',
      vendorCode: -32603,
      provider: 'antigravity',
      raw: {
        code: -32603,
        message: 'Something new happened.',
        data: { next: null },
        extra: ['vendor']
      }
    }
  })
})

test('a stop is stopped only when agy says it was cancelled; an answer that ends normally is completed', () => {
  const noting = () => {
    const turn = running()
    const intent = frames('in', [], 5)
    const noted = turn.provider.agent.fold.apply(
      turn.state,
      {
        kind: 'note',
        opId: 'note/i',
        bytes: Buffer.from(
          JSON.stringify({
            type: 'interrupt-intent',
            commandId: 'x',
            reason: 'stop'
          })
        ),
        stamp: { seq: 5, wallMs: 5000, monoMs: 5, formatVersion: 1 }
      } as RecordEntry,
      intent.ctx
    )
    return { provider: turn.provider, state: noted.state }
  }
  const answered = frames(
    'in',
    [
      { jsonrpc: '2.0', id: 'command/c1/0', result: { stopReason: 'end_turn' } }
    ],
    6
  )
  const normal = noting()
  expect(
    ended(
      normal.provider.agent.fold.apply(
        normal.state,
        answered.entry,
        answered.ctx
      ).out
    )?.event
  ).toMatchObject({ outcome: 'completed' })
  const cancelled = frames(
    'in',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        result: { stopReason: 'cancelled' }
      }
    ],
    6
  )
  const stop = noting()
  expect(
    ended(
      stop.provider.agent.fold.apply(stop.state, cancelled.entry, cancelled.ctx)
        .out
    )?.event
  ).toMatchObject({ outcome: 'stopped' })
})

test('an image-size refusal retains agy’s words and original error', () => {
  const { provider, state } = running()
  const error = {
    code: -32602,
    message: 'Invalid prompt: prompt[1]: image: media exceeds 20MB limit'
  }
  const refused = frames(
    'in',
    [{ jsonrpc: '2.0', id: 'command/c1/0', error }],
    10
  )
  const out = provider.agent.fold.apply(state, refused.entry, refused.ctx).out
  expect(ended(out)?.event).toMatchObject({
    outcome: 'failed',
    error: error.message,
    failure: { message: error.message, raw: error }
  })
})
