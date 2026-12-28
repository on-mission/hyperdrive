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
 * agy's ask_question holds the turn open,
 * each question is shown with its choices, and the answers go back as a
 * continuation prompt in the same turn.
 */

const incarnation = 'question' as Incarnation
const connection = 'stdio#0' as ConnectionId
const settings = { model: 'gemini-4-carbon', settings: { effort: 'medium' } }

type Step =
  | { kind: 'bytes'; dir: 'in' | 'out'; frames: unknown[] }
  | { kind: 'note'; record: unknown }

/** Folds a record from `start`, one entry per step, at positions from `first`. */
const replay = (
  provider: Provider<unknown, Body>,
  start: unknown,
  steps: readonly Step[],
  first = 0
) => {
  let state = start
  const out: FoldOutput<Body>[] = []
  steps.forEach((step, index) => {
    const seq = first + index
    const entry: RecordEntry =
      step.kind === 'bytes'
        ? {
            kind: 'bytes',
            dir: step.dir,
            connection,
            opId: null,
            bytes: Buffer.from(
              step.frames.map(frame => `${JSON.stringify(frame)}\n`).join('')
            ),
            stamp: { seq, wallMs: seq * 1000, monoMs: seq, formatVersion: 1 }
          }
        : ({
            kind: 'note',
            opId: `note/${seq}`,
            bytes: Buffer.from(JSON.stringify(step.record)),
            stamp: { seq, wallMs: seq * 1000, monoMs: seq, formatVersion: 1 }
          } as RecordEntry)
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: entry.kind === 'note' ? 'note' : connection,
        dir:
          entry.kind === 'note' ? 'note' : (entry as { dir: 'in' | 'out' }).dir,
        seq,
        byteOffset
      })
    }
    const step2 = provider.agent.fold.apply(state as never, entry, ctx)
    state = step2.state
    out.push(...(step2.out as FoldOutput<Body>[]))
  })
  return { state, out }
}

const started = (): { provider: Provider<unknown, Body>; start: unknown } => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  const init = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  })
  return { provider, start: init.state }
}

const setup: Step[] = [
  {
    kind: 'bytes',
    dir: 'in',
    frames: [
      {
        jsonrpc: '2.0',
        id: 'initialize',
        result: { agentInfo: { version: '1.6.0' } }
      }
    ]
  },
  {
    kind: 'bytes',
    dir: 'in',
    frames: [{ jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }]
  },
  {
    kind: 'bytes',
    dir: 'in',
    frames: [{ jsonrpc: '2.0', id: 'session/set_model', result: {} }]
  },
  {
    kind: 'bytes',
    dir: 'out',
    frames: [
      {
        jsonrpc: '2.0',
        id: 'command/one/0',
        method: 'session/prompt',
        params: {}
      }
    ]
  }
]

const asking = (questions: string[]): Step =>
  ({
    kind: 'bytes',
    dir: 'in',
    frames: [
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'ask-1',
            name: 'ask_question',
            kind: 'other',
            status: 'in_progress',
            args: {
              questions: questions.map(question => ({
                question,
                options: ['A', 'B']
              }))
            }
          }
        }
      },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'ask-1',
            name: 'ask_question',
            status: 'pending',
            kind: 'other'
          }
        }
      },
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: questions.join('\n') }
          }
        }
      },
      {
        jsonrpc: '2.0',
        id: 'command/one/0',
        result: { stopReason: 'end_turn' }
      }
    ].map(frame => frame) as unknown[]
  }) as Step

test('a stop while a question is open ends the turn stopped and closes the question', () => {
  const { provider, start } = started()
  const held = replay(provider, start, [...setup, asking(['Which color?'])])
  const stopped = replay(
    provider,
    held.state,
    [
      {
        kind: 'note',
        record: { type: 'interrupt-intent', commandId: 's', reason: 'stop' }
      }
    ],
    60
  )
  expect(
    stopped.out.some(
      item =>
        item.type === 'request-closed' &&
        (item as { how: string }).how === 'cancelled'
    )
  ).toBe(true)
  expect(
    stopped.out.some(
      item =>
        item.type === 'event' &&
        (item.event as { outcome?: string }).outcome === 'stopped'
    )
  ).toBe(true)
})
