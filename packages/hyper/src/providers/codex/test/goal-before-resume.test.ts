import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'goal-before-resume' as Incarnation
const connection = 'stdio#0' as ConnectionId
const entry = (
  dir: 'in' | 'out',
  frame: unknown,
  seq: number
): [RecordEntry, FoldContext] => [
  {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, formatVersion: 1, wallMs: seq, monoMs: seq }
  },
  {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir,
      seq,
      byteOffset
    })
  }
]

const sent = (out: readonly FoldOutput<unknown & {}>[]) =>
  out.flatMap(item =>
    item.type === 'send'
      ? [
          JSON.parse(Buffer.from(item.bytes).toString()) as {
            id: string
            method: string
          }
        ]
      : []
  )

// A stopped agent started with a goal clear: the call goes after
// initialize, and the thread resumes only after Codex answers it.
test.each([
  ['an answer', { result: { cleared: true } }, { goal: null, turnId: null }],
  [
    'an error',
    { error: { code: -32600, message: 'no goal to clear' } },
    { refused: { message: 'no goal to clear', provider: 'codex' } }
  ]
])('a goal call the agent starts with: %s resumes the thread and settles the command', (_, answer, result) => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    resume: { vendorSessionId: 'thread' },
    body: null,
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    beforeResume: { commandId: 'clear', command: { type: 'clear-goal' } }
  })
  let seq = 0
  const apply = (dir: 'in' | 'out', frame: unknown) => {
    const [e, c] = entry(dir, frame, seq++)
    return provider.agent.fold.apply(state, e, c).out
  }
  const afterInitialize = apply('in', { id: 'initialize', result: {} })
  const calls = sent(afterInitialize)
  expect(calls.map(call => call.method)).toContain('thread/goal/clear')
  expect(calls.map(call => call.method)).not.toContain('thread/resume')
  const call = calls.find(item => item.method === 'thread/goal/clear')
  expect(call).toMatchObject({
    id: 'command/clear/0',
    params: { threadId: 'thread', origin: 'user' }
  })
  apply('out', call)
  const afterAnswer = apply('in', { id: 'command/clear/0', ...answer })
  expect(sent(afterAnswer).map(item => item.method)).toEqual(['thread/resume'])
  const settled = afterAnswer.filter(item => item.type === 'goal-result')
  expect(settled).toHaveLength(1)
  expect(settled[0]).toMatchObject({ commandId: 'clear', result })
})
