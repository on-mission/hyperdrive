import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { antigravity } from '../index.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId

const entry = (
  dir: 'in' | 'out',
  frames: readonly unknown[],
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => {
  const bytes = Buffer.from(
    frames.map(frame => `${JSON.stringify(frame)}\n`).join('')
  )
  return {
    entry: {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes,
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    },
    ctx: {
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
  }
}

const ready = () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: { model: 'gemini-4-hydrogen', settings: { interaction: 'plan' } },
    tools: { tools: [], hash: '' }
  })
  const init = entry(
    'in',
    [{ jsonrpc: '2.0', id: 'initialize', result: {} }],
    0
  )
  state = provider.agent.fold.apply(state, init.entry, init.ctx).state
  const made = entry(
    'in',
    [{ jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }],
    1
  )
  state = provider.agent.fold.apply(state, made.entry, made.ctx).state
  return { provider, state }
}

test('a completed agy plan artifact is a full snapshot; later edits replace it', () => {
  const { provider, state: start } = ready()
  const prompt = entry(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    2
  )
  let state = provider.agent.fold.apply(start, prompt.entry, prompt.ctx).state
  const update = (
    seq: number,
    id: string,
    path: string,
    content: unknown[],
    metadata = false
  ) => {
    const open = entry(
      'in',
      [
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: id,
              name: 'write_file',
              kind: 'edit',
              rawInput: metadata
                ? {
                    Path: path,
                    ArtifactMetadata: {
                      RequestFeedback: true,
                      UserFacing: true
                    }
                  }
                : { Path: path }
            }
          }
        }
      ],
      seq
    )
    state = provider.agent.fold.apply(state, open.entry, open.ctx).state
    const done = entry(
      'in',
      [
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: id,
              name: 'write_file',
              kind: 'edit',
              status: 'completed',
              content: content.map(value => ({
                type: 'diff',
                path,
                ...(value as object)
              }))
            }
          }
        }
      ],
      seq + 1
    )
    const result = provider.agent.fold.apply(state, done.entry, done.ctx)
    state = result.state
    return result.out
      .filter(item => item.type === 'event')
      .map(item => item.event)
  }
  const planPath = '/home/person/.gemini/antigravity-cli/brain/v1/renamed.md'
  const first = update(3, 'one', planPath, [{ newText: 'first\nplan' }], true)
  expect(first).toContainEqual(
    expect.objectContaining({
      type: 'plan',
      state: 'snapshot',
      role: 'prose',
      text: 'first\nplan',
      turnId: 'c1'
    })
  )
  expect(first).toContainEqual(
    expect.objectContaining({ type: 'tool.completed' })
  )
  const finish = entry(
    'in',
    [
      { jsonrpc: '2.0', id: 'command/c1/0', result: { stopReason: 'end_turn' } }
    ],
    5
  )
  const ended = provider.agent.fold.apply(state, finish.entry, finish.ctx)
  const saved = ended.out.find(
    item => item.type === 'turn-ended' && item.settled
  )
  if (saved?.type !== 'turn-ended' || !saved.settled)
    throw new Error('missing body')
  expect(saved.body.planArtifactPath).toBe(planPath)
  state = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: saved.body
  }).state
  const next = entry(
    'out',
    [
      {
        jsonrpc: '2.0',
        id: 'command/c2/0',
        method: 'session/prompt',
        params: {}
      }
    ],
    6
  )
  state = provider.agent.fold.apply(state, next.entry, next.ctx).state
  const edited = update(7, 'two', planPath, [
    { oldText: 'first\nplan', newText: 'entire revised plan' }
  ])
  expect(edited).toContainEqual(
    expect.objectContaining({ type: 'plan', text: 'entire revised plan' })
  )
  const partial = update(9, 'three', planPath, [{ oldText: 'old' }])
  expect(partial.some(event => event.type === 'plan')).toBe(false)
  const scratch = update(
    9,
    'scratch',
    '/home/person/.gemini/antigravity-cli/brain/v1/scratch.md',
    [{ newText: 'scratch' }]
  )
  expect(scratch.some(event => event.type === 'plan')).toBe(false)
  const task = update(
    11,
    'task',
    '/home/person/.gemini/antigravity-cli/brain/v1/task.md',
    [{ newText: 'task list' }]
  )
  expect(task.some(event => event.type === 'plan')).toBe(false)
  const ordinary = update(13, 'four', '/tmp/project/implementation_plan.md', [
    { newText: 'ordinary file' }
  ])
  expect(ordinary.some(event => event.type === 'plan')).toBe(false)
})

test('agy metadata identifies a plan only in its artifact directory and plan mode', async () => {
  const { planArtifactCandidate } = await import('../plan-artifact.js')
  const path = '/Users/u/.gemini/antigravity-cli/brain/v1/anything.md'
  const update = {
    sessionUpdate: 'tool_call',
    rawInput: {
      Path: path,
      ArtifactMetadata: { UserFacing: true, RequestFeedback: true }
    }
  }
  expect(planArtifactCandidate(update, 'v1', 'plan')).toBe(path)
  expect(planArtifactCandidate(update, 'v1', 'default')).toBeUndefined()
  expect(planArtifactCandidate(update, 'other', 'plan')).toBeUndefined()
  expect(
    planArtifactCandidate({ ...update, rawInput: { Path: path } }, 'v1', 'plan')
  ).toBeUndefined()
})
