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

// The model list as Grok 1.0.116 answered session/new (shortened).
const models = {
  currentModelId: 'grok-4.5',
  availableModels: [
    {
      modelId: 'grok-4.7',
      name: 'Grok 4.7',
      _meta: { totalContextTokens: 256000 }
    },
    {
      modelId: 'grok-4.5',
      name: 'Grok 4.5',
      _meta: { totalContextTokens: 256000 }
    }
  ]
}

const turn = (seq: number, id: string) => [
  entry(seq, 'out', {
    jsonrpc: '2.0',
    id: `command/${id}/0`,
    method: 'session/prompt',
    params: { sessionId: 'vendor-1', prompt: [] }
  }),
  entry(seq + 1, 'in', {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: {
      sessionId: 'vendor-1',
      _meta: { promptId: `p-${id}` },
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: `p-${id}`,
        stop_reason: 'end_turn',
        usage: { inputTokens: 24000, outputTokens: 100, totalTokens: 24100 }
      }
    }
  }),
  entry(seq + 2, 'in', {
    jsonrpc: '2.0',
    id: `command/${id}/0`,
    result: { stopReason: 'end_turn', _meta: { totalTokens: 24100 } }
  })
]

test('usage.context.limit is the window from Grok’s model list, or the one model_changed selects', () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: { model: 'grok-4.5' },
    tools: { tools: [], hash: '' }
  })
  let state = started.state
  const outs: FoldOutput<Body>[] = []
  const feed = (item: RecordEntry) => {
    const next = provider.agent.fold.apply(state, item, {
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
    state = next.state
    outs.push(...next.out)
  }
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  feed(entry(1, 'out', JSON.parse(Buffer.from(initialize.bytes).toString())))
  feed(entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} }))
  feed(
    entry(3, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: {}
    })
  )
  feed(
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1', models }
    })
  )
  for (const item of turn(10, 'c1')) feed(item)
  feed(
    entry(20, 'in', {
      jsonrpc: '2.0',
      method: '_x.ai/session_notification',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'model_changed',
          model_id: 'grok-4.5',
          reasoning_effort: 'low',
          context_window_selection: 500000
        }
      }
    })
  )
  for (const item of turn(30, 'c2')) feed(item)
  const limits = outs.flatMap(item =>
    item.type === 'event' && item.event.type === 'usage'
      ? [[item.event['turnId'], item.event['context']]]
      : []
  )
  expect(limits).toEqual([
    ['c1', { used: 24100, limit: 256000 }],
    ['c2', { used: 24100, limit: 500000 }]
  ])
})
