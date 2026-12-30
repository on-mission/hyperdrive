import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

test('a replaced host attributes a helper tool after the root turn and exposes turnless approvals and questions', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const a = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: {
      hash: '',
      tools: [
        {
          id: 'helper-echo',
          name: 'echo',
          description: 'Echo',
          inputSchema: { type: 'object' },
          schemaVersion: 1
        }
      ]
    }
  }).state
  a.turn = 'root-turn'
  const feed = (state: typeof a, frame: unknown) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)
    if (!entry) throw new Error('entry missing')
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: stdio,
          dir: 'in',
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  }
  feed(a, {
    kind: 'message',
    message: {
      type: 'system',
      subtype: 'task_started',
      task_type: 'local_agent',
      task_id: 'task-1',
      tool_use_id: 'helper-1',
      description: 'helper'
    }
  })
  const root = feed(a, {
    kind: 'message',
    message: { type: 'result', is_error: false }
  })
  const end = root.find(
    output => output.type === 'turn-ended' && output.settled
  )
  if (end?.type !== 'turn-ended' || !end.settled)
    throw new Error('missing boundary')
  const b = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: end.body
  }).state
  const request = feed(b, {
    kind: 'callback',
    id: 'host-cb',
    name: 'host-tool',
    input: {
      name: 'echo',
      arguments: { text: 'hi' },
      _meta: { 'claudecode/toolUseId': 'tool-1' }
    }
  })
  expect(request.some(output => output.type === 'request-opened')).toBe(false)
  expect(request.some(output => output.type === 'arm-timer')).toBe(false)
  const started = feed(b, {
    kind: 'message',
    message: {
      type: 'assistant',
      parent_tool_use_id: 'helper-1',
      message: {
        id: 'message-1',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'mcp__hyper__echo' }]
      }
    }
  })
  const opened = started.find(output => output.type === 'request-opened')
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'tool-call')
    throw new Error('helper request missing')
  expect(opened.what.origin).toMatchObject({
    helperId: 'helper-1',
    turnId: null
  })
  expect(opened.what.toolId).toBe('helper-echo')
  feed(b, {
    kind: 'message',
    message: {
      type: 'assistant',
      parent_tool_use_id: 'helper-1',
      message: {
        id: 'helper-more',
        content: [
          { type: 'tool_use', id: 'tool-permission', name: 'Bash' },
          { type: 'tool_use', id: 'tool-question', name: 'AskUserQuestion' }
        ]
      }
    }
  })
  expect(b.attribution['tool-permission']).toBe('helper-1')
  expect(b.attribution['tool-question']).toBe('helper-1')
  const backgroundRequests: string[] = []
  for (const [id, tool, input] of [
    ['permission', 'Bash', { command: 'printf hi' }],
    [
      'question',
      'AskUserQuestion',
      { questions: [{ question: 'Color?', options: [{ label: 'Blue' }] }] }
    ]
  ] as const) {
    const outputs = feed(b, {
      kind: 'callback',
      id,
      name: 'permission',
      input: {
        toolName: tool,
        toolInput: input,
        options: { toolUseID: `tool-${id}` }
      }
    })
    expect(
      outputs.some(
        output =>
          output.type === 'request-opened' && output.what.kind === 'approval'
      )
    ).toBe(true)
    const openedApproval = outputs.find(
      output => output.type === 'request-opened'
    )
    if (openedApproval?.type !== 'request-opened')
      throw new Error('missing approval')
    expect(openedApproval.what).toMatchObject({
      kind: 'approval',
      origin: { turnId: null, helperId: 'helper-1' },
      subject: { helperId: 'helper-1' }
    })
    backgroundRequests.push(openedApproval.request)
    expect(outputs.some(output => output.type === 'send')).toBe(false)
  }
  b.turn = 'unrelated-turn'
  const unrelated = feed(b, {
    kind: 'message',
    message: { type: 'result', is_error: false }
  })
  expect(unrelated).toContainEqual({
    type: 'turn-ended',
    turnId: 'unrelated-turn',
    settled: false
  })
  expect(
    unrelated.some(
      output =>
        output.type === 'request-closed' &&
        backgroundRequests.includes(output.request)
    )
  ).toBe(false)
})

test('a held helper callback replays across host replacement before its tool start', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const a = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: {
      hash: '',
      tools: [
        {
          name: 'echo',
          description: 'Echo',
          inputSchema: { type: 'object' },
          schemaVersion: 1
        }
      ]
    }
  }).state
  a.turn = 'root'
  const append = (frame: unknown) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)
    if (!entry) throw new Error('missing entry')
    return entry
  }
  const apply = (
    state: typeof a,
    entry: NonNullable<ReturnType<typeof keeper.record.at>>
  ) =>
    bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: stdio,
          dir: 'in',
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  apply(
    a,
    append({
      kind: 'message',
      message: {
        type: 'system',
        subtype: 'task_started',
        task_type: 'local_agent',
        task_id: 'task',
        tool_use_id: 'helper',
        description: 'helper'
      }
    })
  )
  const root = apply(
    a,
    append({ kind: 'message', message: { type: 'result', is_error: false } })
  )
  const end = root.find(
    output => output.type === 'turn-ended' && output.settled
  )
  if (end?.type !== 'turn-ended' || !end.settled)
    throw new Error('missing root boundary')
  const b = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: end.body
  }).state
  const callback = append({
    kind: 'callback',
    id: 'callback',
    name: 'host-tool',
    input: {
      name: 'echo',
      arguments: { text: 'hi' },
      _meta: { 'claudecode/toolUseId': 'tool' }
    }
  })
  const heldB = apply(b, callback)
  expect(heldB.some(output => output.type === 'arm-timer')).toBe(false)
  expect(heldB.some(output => output.type === 'request-opened')).toBe(false)
  const c = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: end.body
  }).state
  expect(apply(c, callback)).toEqual(heldB)
  const started = apply(
    c,
    append({
      kind: 'message',
      message: {
        type: 'assistant',
        parent_tool_use_id: 'helper',
        message: {
          id: 'assistant',
          content: [{ type: 'tool_use', id: 'tool', name: 'mcp__hyper__echo' }]
        }
      }
    })
  )
  const opened = started.filter(output => output.type === 'request-opened')
  expect(opened).toHaveLength(1)
  expect(opened[0]).toMatchObject({
    what: {
      kind: 'tool-call',
      callId: 'tool',
      origin: { helperId: 'helper', turnId: null }
    }
  })
})
