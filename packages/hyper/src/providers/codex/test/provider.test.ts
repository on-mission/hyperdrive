import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { z } from 'zod'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { opId } from '../../../keeper/record.js'
import { configureTools } from '../../../manager/tools.js'
import { sessionId as testSessionId } from '../../../test/fake-keeper.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'
import type { Body } from '../state.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
function input(frame: unknown, seq: number) {
  const bytes = Buffer.from(`${JSON.stringify(frame)}\n`)
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes,
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
  return { entry, ctx }
}
// From the ephemeral fork hang. The notification and RPC reply shared one read.
const promptRpc = {
  id: 'command/remember/0',
  method: 'turn/start',
  params: { threadId: 'root' }
}
const promptTurn = {
  id: 'remember-turn',
  clientTurnId: null,
  status: 'inProgress'
}
const promptStarted = {
  method: 'turn/started',
  params: { threadId: 'root', turn: promptTurn }
}
const promptReply = { id: promptRpc.id, result: { turn: promptTurn } }

test.each([
  'reply-first',
  'started-first'
] as const)('attributes the exact Codex turn in %s order at every byte split', order => {
  const frames =
    order === 'reply-first'
      ? [promptReply, promptStarted]
      : [promptStarted, promptReply]
  const bytes = Buffer.from(
    frames.map(frame => JSON.stringify(frame)).join('\n') + '\n'
  )
  const provider = codex({ clientName: 'Hyper' })
  for (let split = 0; split <= bytes.length; split++) {
    const { state } = provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      body: { thread: 'root', settings: {} },
      folder: '/',
      settings: {},
      tools: { tools: [], hash: '' },
      sessionId: 'live' as SessionId,
      incarnation
    })
    const rpc = input(promptRpc, 0)
    provider.agent.fold.apply(
      state,
      { ...rpc.entry, dir: 'out', opId: null } as RecordEntry,
      {
        ...rpc.ctx,
        anchorAt: offset => ({ ...rpc.ctx.anchorAt(offset), dir: 'out' })
      }
    )
    const vendor = input(
      {
        method: 'turn/started',
        params: { threadId: 'root', turn: { id: 'vendor-turn' } }
      },
      1
    )
    expect(
      provider.agent.fold.apply(state, vendor.entry, vendor.ctx).out
    ).toContainEqual({
      type: 'turn-started',
      turnId: 'vendor-turn'
    })
    const out = [bytes.subarray(0, split), bytes.subarray(split)].flatMap(
      (part, index) => {
        const frame = input(null, index + 2)
        return provider.agent.fold.apply(
          state,
          { ...frame.entry, bytes: part } as RecordEntry,
          frame.ctx
        ).out
      }
    )
    expect(
      out.filter(
        item => item.type === 'turn-started' && item.commandId !== undefined
      )
    ).toEqual([
      expect.objectContaining({
        type: 'turn-started',
        turnId: promptTurn.id,
        commandId: 'remember'
      })
    ])
    expect(
      out.filter(
        item => item.type === 'event' && item.event.type === 'turn.started'
      )
    ).toHaveLength(1)
  }
})

test('recorded settings change the next turn and usage uses per-call counts', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: {
      thread: 'root',
      settings: { model: 'gpt-6.1-terra', sandbox: 'read-only' }
    }
  })
  const writes = provider.agent.driver.encode(
    state,
    {
      type: 'set-model',
      settings: {
        model: 'gpt-6-luna',
        settings: { permission: 'accept-edits' }
      }
    },
    'settings'
  )
  if (!Array.isArray(writes) || !writes[0] || !('note' in writes[0]))
    throw new Error('settings note missing')
  const note: RecordEntry = {
    kind: 'note',
    opId: 'settings',
    bytes: Buffer.from(
      JSON.stringify({
        type: 'command-note',
        commandId: 'settings',
        note: writes[0].note
      })
    ),
    stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
  }
  const context: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq: 1,
      byteOffset
    })
  }
  provider.agent.fold.apply(state, note, context)
  const prompt = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'hi' },
    'prompt'
  )
  if (!Array.isArray(prompt) || !prompt[0] || !('bytes' in prompt[0]))
    throw new Error('prompt refused')
  expect(
    JSON.parse(Buffer.from(prompt[0].bytes).toString()).params
  ).toMatchObject({
    model: 'gpt-6-luna',
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'workspaceWrite' }
  })
  const start = input(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn' } }
    },
    2
  )
  provider.agent.fold.apply(state, start.entry, start.ctx)
  const counts = {
    inputTokens: 100,
    cachedInputTokens: 20,
    cacheWriteInputTokens: 0,
    outputTokens: 10,
    reasoningOutputTokens: 2,
    totalTokens: 110
  }
  const frame = input(
    {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'root',
        turnId: 'turn',
        tokenUsage: { last: counts, total: counts, modelContextWindow: 1000 }
      }
    },
    3
  )
  const output = provider.agent.fold.apply(state, frame.entry, frame.ctx).out
  expect(output).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        turnId: 'turn',
        model: 'gpt-6-luna',
        tokens: expect.objectContaining({ input: 100, output: 10, total: 110 }),
        context: { used: 110, limit: 1000 }
      })
    })
  )
  expect(
    provider.agent.fold
      .apply(state, frame.entry, frame.ctx)
      .out.some(item => item.type === 'event' && item.event.type === 'usage')
  ).toBe(false)
  const end = input(
    {
      method: 'turn/completed',
      params: { threadId: 'root', turn: { id: 'turn', status: 'completed' } }
    },
    4
  )
  const ended = provider.agent.fold
    .apply(state, end.entry, end.ctx)
    .out.find(item => item.type === 'turn-ended' && item.settled)
  if (ended?.type !== 'turn-ended' || !ended.settled)
    throw new Error('turn did not settle')
  const restored = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: ended.body
  }).state
  const late = input(
    {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'root',
        turnId: 'turn',
        tokenUsage: {
          last: counts,
          total: { ...counts, totalTokens: 220 },
          modelContextWindow: 1000
        }
      }
    },
    5
  )
  expect(
    provider.agent.fold.apply(state, late.entry, late.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        tokens: expect.objectContaining({ total: 220 })
      })
    })
  )
  expect(provider.agent.fold.apply(restored, late.entry, late.ctx).out).toEqual(
    provider.agent.fold.apply(
      provider.agent.fold.initial({
        nodeBinary: process.execPath,
        mode: 'continue',
        folder: '/',
        settings: {},
        tools: { hash: '', tools: [] },
        sessionId: 'live' as SessionId,
        incarnation,
        body: ended.body
      }).state,
      late.entry,
      late.ctx
    ).out
  )
  const restoredAgain = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: ended.body
  }).state
  expect(
    provider.agent.fold.apply(restoredAgain, late.entry, late.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        tokens: expect.objectContaining({ total: 220 })
      })
    })
  )
  const reroute = input(
    {
      method: 'model/rerouted',
      params: {
        turnId: 'turn',
        fromModel: 'gpt-6-luna',
        toModel: 'gpt-6.1-terra'
      }
    },
    6
  )
  expect(
    provider.agent.fold.apply(state, reroute.entry, reroute.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        model: 'gpt-6.1-terra',
        tokens: expect.objectContaining({ total: 220 })
      })
    })
  )
  const nextStart = input(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'next' } }
    },
    7
  )
  provider.agent.fold.apply(state, nextStart.entry, nextStart.ctx)
  const nextEnd = input(
    {
      method: 'turn/completed',
      params: { threadId: 'root', turn: { id: 'next', status: 'completed' } }
    },
    8
  )
  const nextSettled = provider.agent.fold
    .apply(state, nextEnd.entry, nextEnd.ctx)
    .out.find(item => item.type === 'turn-ended' && item.settled)
  if (nextSettled?.type !== 'turn-ended' || !nextSettled.settled)
    throw new Error('next turn did not settle')
  const olderRestore = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: nextSettled.body
  }).state
  const olderLate = input(
    {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'root',
        turnId: 'turn',
        tokenUsage: {
          last: counts,
          total: { ...counts, totalTokens: 330 },
          modelContextWindow: 1000
        }
      }
    },
    9
  )
  expect(
    provider.agent.fold.apply(olderRestore, olderLate.entry, olderLate.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        turnId: 'turn',
        model: 'gpt-6.1-terra',
        tokens: expect.objectContaining({ total: 330 })
      })
    })
  )
})
test.each([
  { kind: 'latest' },
  { kind: 'through-turn', turnId: 'turn-1' }
] as const)('candidate startup forks %j with the stored settings', point => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'fork',
    folder: '/',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {
      folder: '/tmp',
      model: 'gpt-6.1-terra',
      sandbox: 'read-only',
      appendSystemPrompt: 'instructions'
    },
    tools: { tools: [], hash: '' },
    source: { vendorSessionId: 'parent' },
    point
  })
  const init = input({ id: 'initialize', result: {} }, 1)
  const sent = provider.agent.fold
    .apply(state, init.entry, init.ctx)
    .out.find(item => item.type === 'send' && item.actionId === 'thread')
  if (sent?.type !== 'send') throw new Error('fork not sent')
  const fork = JSON.parse(Buffer.from(sent.bytes).toString())
  expect(fork).toMatchObject({
    method: 'thread/fork',
    params: {
      threadId: 'parent',
      model: 'gpt-6.1-terra',
      cwd: '/tmp',
      sandbox: 'read-only',
      developerInstructions: 'instructions',
      ephemeral: false
    }
  })
  expect(fork.params.lastTurnId).toBe(
    point.kind === 'through-turn' ? 'turn-1' : undefined
  )
  const result = input({ id: 'thread', result: { thread: { id: 'child' } } }, 2)
  expect(
    provider.agent.fold.apply(state, result.entry, result.ctx).out
  ).toContainEqual({
    type: 'vendor-session',
    resume: { vendorSessionId: 'child' }
  })
})

test('a Codex user question opens and answers the original vendor request', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const frame = input(
    {
      id: 17,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'root',
        turnId: 'turn',
        itemId: 'item',
        isBlocking: true,
        questions: [
          {
            id: 'q1',
            header: 'Choice',
            question: 'Which?',
            options: [{ label: 'A', description: 'The first' }]
          },
          {
            id: 'q2',
            header: '',
            question: 'Or?',
            isOther: true,
            options: [{ label: 'B', description: 'The second' }]
          },
          {
            id: 'q3',
            header: 'Token',
            question: 'Your token?',
            isSecret: true,
            options: null
          }
        ]
      }
    },
    1
  )
  const outputs = provider.agent.fold.apply(state, frame.entry, frame.ctx).out
  const request = outputs.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened') throw new Error('question not opened')
  expect(request.what).toMatchObject({
    kind: 'question',
    question: {
      questionId: request.request,
      request: { id: 17, method: 'item/tool/requestUserInput' },
      questions: [
        {
          id: 'q1',
          text: 'Which?',
          header: 'Choice',
          options: [{ label: 'A', description: 'The first' }],
          multiSelect: false,
          allowsText: false
        },
        {
          id: 'q2',
          text: 'Or?',
          options: [{ label: 'B', description: 'The second' }],
          multiSelect: false,
          allowsText: true
        },
        {
          id: 'q3',
          header: 'Token',
          options: [],
          allowsText: true,
          secret: true
        }
      ]
    }
  })
  expect(outputs).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({ type: 'question' })
    })
  )
  const writes = provider.agent.driver.encode(
    state,
    {
      type: 'reply',
      request: request.request,
      reply: {
        answers: {
          q1: { options: ['A'] },
          q2: { options: ['B'], text: 'Both' },
          q3: { text: 'hunter2' }
        },
        text: 'not sent to Codex'
      }
    },
    request.request
  )
  if (!Array.isArray(writes)) throw new Error('answer refused')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(Buffer.from(writes[0]!.bytes).toString())).toEqual({
    id: 17,
    result: {
      answers: {
        q1: { answers: ['A'] },
        q2: { answers: ['B', 'Both'] },
        q3: { answers: ['hunter2'] }
      }
    }
  })
  // A decline is the response with no answers.
  const declined = provider.agent.driver.encode(
    state,
    { type: 'reply', request: request.request, reply: { declined: true } },
    request.request
  )
  if (!Array.isArray(declined)) throw new Error('decline refused')
  expect(JSON.parse(Buffer.from(declined[0]!.bytes).toString())).toEqual({
    id: 17,
    result: { answers: {} }
  })
})
test('an async agent question stays open after completion and its answer starts a turn', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: {
      thread: 'root',
      settings: { model: 'gpt-6.1-terra', sandbox: 'read-only' }
    }
  })
  const apply = (frame: unknown, seq: number) => {
    const value = input(frame, seq)
    return provider.agent.fold.apply(state, value.entry, value.ctx).out
  }
  apply(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn-async' } }
    },
    1
  )
  const outputs = apply(
    {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn-async',
        item: {
          type: 'agentMessage',
          id: 'async-item',
          text: 'Continue?',
          phase: 'final_answer',
          delivery: 'async',
          questions: [
            { title: 'Continue?', options: [] },
            { title: 'Which color?', options: ['Red', 'Blue'] }
          ]
        }
      }
    },
    2
  )
  expect(outputs).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'question',
        questionId: 'async:async-item',
        questions: [
          {
            id: '1',
            text: 'Continue?',
            options: [],
            multiSelect: false,
            allowsText: true
          },
          {
            id: '2',
            text: 'Which color?',
            options: [{ label: 'Red' }, { label: 'Blue' }],
            multiSelect: false,
            allowsText: true
          }
        ]
      })
    })
  )
  const opened = outputs.find(item => item.type === 'request-opened')
  if (opened?.type !== 'request-opened')
    throw new Error('async question not opened')
  const ended = apply(
    {
      method: 'turn/completed',
      params: {
        threadId: 'root',
        turn: { id: 'turn-async', status: 'completed' }
      }
    },
    3
  )
  expect(
    ended.some(
      item => item.type === 'request-closed' && item.request === opened.request
    )
  ).toBe(false)
  const result = provider.agent.driver.encode(
    state,
    {
      type: 'reply',
      request: opened.request,
      reply: {
        answers: { '1': { text: 'Yes' }, '2': { options: ['Blue'] } },
        text: 'Continue?\nYes\n\nWhich color?\nBlue'
      }
    },
    opened.request
  )
  if (!Array.isArray(result)) throw new Error('answer refused')
  expect(result).toHaveLength(2)
  expect(result[0]).toMatchObject({
    note: {
      type: 'codex-async-answer',
      answers: { '1': { text: 'Yes' }, '2': { options: ['Blue'] } }
    }
  })
  if (!result[1] || !('bytes' in result[1]))
    throw new Error('answer turn missing')
  // A decline sends Codex nothing: its note closes the ask here.
  const declined = provider.agent.driver.encode(
    state,
    { type: 'reply', request: opened.request, reply: { declined: true } },
    'decline'
  )
  expect(declined).toEqual([
    { note: { type: 'codex-async-decline', request: opened.request } }
  ])
  const closing = structuredClone(state)
  const noted = provider.agent.fold.apply(
    closing,
    {
      kind: 'note',
      opId: 'note',
      bytes: Buffer.from(
        JSON.stringify({
          type: 'command-note',
          commandId: 'decline',
          note: { type: 'codex-async-decline', request: opened.request }
        })
      ),
      stamp: { seq: 9, wallMs: 9, monoMs: 9, formatVersion: 1 }
    },
    input({}, 9).ctx
  ).out
  expect(noted).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'question.answered',
        questionId: 'async:async-item',
        outcome: 'declined',
        answers: {},
        text: ''
      })
    })
  )
  expect(noted).toContainEqual({
    type: 'request-closed',
    request: opened.request,
    how: 'answered'
  })
  expect(JSON.parse(Buffer.from(result[1].bytes).toString())).toMatchObject({
    method: 'turn/start',
    params: {
      threadId: 'root',
      input: [{ type: 'text', text: 'Continue?\nYes\n\nWhich color?\nBlue' }]
    }
  })
})

test.each([
  { id: 'thread', result: { thread: { id: 'wrong' } } },
  { id: 'thread', error: { message: 'archived' } }
])('resume mismatch or error refuses without publishing another thread', frame => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    resume: { vendorSessionId: 'right' },
    body: null
  })
  const message = input(frame, 0)
  const out = provider.agent.fold.apply(state, message.entry, message.ctx).out
  expect(out.some(x => x.type === 'problem')).toBe(true)
  expect(out.some(x => x.type === 'vendor-session')).toBe(false)
})

test('resolved catalogue permission and instructions are encoded at thread start', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {
      folder: '/tmp',
      model: 'gpt-6.1-terra',
      settings: { permission: 'accept-edits' },
      appendSystemPrompt: 'Follow the plan.'
    },
    tools: { tools: [], hash: '' }
  })
  const response = input({ id: 'initialize', result: {} }, 0)
  const sends = provider.agent.fold
    .apply(state, response.entry, response.ctx)
    .out.filter(x => x.type === 'send')
  const thread = sends.find(x => x.type === 'send' && x.actionId === 'thread')
  if (thread?.type !== 'send') throw new Error('thread send missing')
  expect(JSON.parse(Buffer.from(thread.bytes).toString())).toMatchObject({
    method: 'thread/start',
    params: {
      cwd: '/tmp',
      model: 'gpt-6.1-terra',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      developerInstructions: 'Follow the plan.'
    }
  })
})

test('all offered approval decisions return the exact vendor value', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const decisions = [
    'accept',
    'acceptForSession',
    {
      acceptWithExecpolicyAmendment: { execpolicy_amendment: ['echo', 'hello'] }
    },
    {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: { action: 'allow', host: 'example.org' }
      }
    },
    'decline',
    'cancel'
  ]
  const frame = {
    id: 42,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'root',
      turnId: 'turn',
      itemId: 'item',
      command: 'echo hello',
      availableDecisions: decisions,
      additionalPermissions: { network: { enabled: true } }
    }
  }
  const entry = input(frame, 1)
  const opened = provider.agent.fold
    .apply(state, entry.entry, entry.ctx)
    .out.find(x => x.type === 'request-opened')
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'approval')
    throw Error('approval missing')
  const subject = opened.what.subject as {
    request: unknown
    choices: { id: string }[]
  }
  expect(subject.request).toEqual(frame)
  expect(subject.choices).toHaveLength(decisions.length)
  for (const [index, decision] of decisions.entries()) {
    const encoded = provider.agent.driver.encode(
      state,
      {
        type: 'answer',
        request: opened.request,
        answer: subject.choices[index]!.id
      },
      `answer-${index}`
    )
    if (!Array.isArray(encoded)) throw Error('answer refused')
    expect(
      encoded.map(x => JSON.parse(Buffer.from(x.bytes).toString()))
    ).toEqual([{ id: 42, result: { decision } }])
  }
})

test('a Codex MCP form offers its schema and encodes each elicitation reply', () => {
  const { driver, fold } = codex({ clientName: 'Hyper' }).agent
  const initial = fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: testSessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  // MCP request captured on 0.177.4, with shortened thread and turn ids.
  const requestedSchema = {
    type: 'object',
    properties: {
      color: { type: 'string', enum: ['red', 'blue'] },
      count: { type: 'integer', minimum: 1, maximum: 5 },
      name: { type: 'string', title: 'Your name', description: 'Any name' },
      sure: { type: 'boolean', default: false },
      tags: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } }
    },
    required: ['name', 'count']
  }
  const frame = {
    method: 'mcpServer/elicitation/request',
    id: 0,
    params: {
      threadId: 'root',
      turnId: 'turn',
      serverName: 'elicitprobe',
      environmentId: null,
      mode: 'form',
      _meta: null,
      message: 'case accept',
      requestedSchema
    }
  }
  const { entry, ctx } = input(frame, 1)
  const { state, out } = fold.apply(initial.state, entry, ctx)
  const opened = out.find(x => x.type === 'request-opened')
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'approval')
    throw new Error('approval missing')
  expect(opened.what.subject).toMatchObject({
    request: frame,
    choices: [
      { id: 'accept', effect: 'approve', contentSchema: requestedSchema },
      { id: 'decision-1', effect: 'decline' },
      { id: 'decision-2', effect: 'cancel' }
    ]
  })

  // The provider forwards the content even when it differs from the schema.
  const content = { name: 'Ada', count: 'three', sure: false, tags: ['y'] }
  const replies = [
    [
      { choiceId: 'accept', content },
      { action: 'accept', content }
    ],
    ['accept', { action: 'accept' }],
    ['decision-1', { action: 'decline' }],
    ['decision-2', { action: 'cancel' }]
  ] as const
  for (const [answer, result] of replies) {
    const encoded = driver.encode(
      state,
      { type: 'answer', request: opened.request, answer },
      'answer'
    )
    if (!Array.isArray(encoded)) throw new Error('answer refused')
    expect(
      encoded.map(x => JSON.parse(Buffer.from(x.bytes).toString()))
    ).toEqual([{ id: 0, result }])
  }
})

test('plan setting reaches turn/start as Codex collaborationMode', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: {
      thread: 'root',
      settings: {
        model: 'gpt-6.1-terra',
        sandbox: 'read-only',
        interaction: 'plan',
        effort: 'low'
      }
    }
  })
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'hi' },
    'prompt'
  )
  if (!Array.isArray(encoded)) throw Error('prompt refused')
  expect(JSON.parse(Buffer.from(encoded[0]!.bytes).toString())).toMatchObject({
    method: 'turn/start',
    params: {
      collaborationMode: {
        mode: 'plan',
        settings: { model: 'gpt-6.1-terra', reasoning_effort: 'low' }
      }
    }
  })
})

test('a saved default mode explicitly leaves plan after replay', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: {
      thread: 'root',
      settings: {
        model: 'gpt-6.1-terra',
        sandbox: 'read-only',
        interaction: 'default',
        appendSystemPrompt: 'custom instructions'
      }
    }
  })
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'hi' },
    'prompt'
  )
  if (!Array.isArray(encoded)) throw Error('prompt refused')
  expect(JSON.parse(Buffer.from(encoded[0]!.bytes).toString())).toMatchObject({
    method: 'turn/start',
    params: {
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-6.1-terra', developer_instructions: null }
      }
    }
  })
})

test('an archived resume unarchives once then retries the same resume', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: { model: 'test', folder: '/', sandbox: 'read-only' },
    tools: { tools: [], hash: '' },
    resume: { vendorSessionId: 'root' },
    body: null
  })
  const apply = (frame: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
    const item = input(frame, seq)
    if (item.entry.kind !== 'bytes') throw Error('not bytes')
    item.entry.dir = dir
    return provider.agent.fold.apply(state, item.entry, item.ctx).out
  }
  const start = apply({ id: 'initialize', result: {} }, 1).find(
    x => x.type === 'send' && x.actionId === 'thread'
  )
  if (start?.type !== 'send') throw Error('missing resume')
  const original = JSON.parse(Buffer.from(start.bytes).toString())
  apply(original, 2, 'out')
  const response = apply(
    {
      id: 'thread',
      error: { code: -32000, message: 'session root is archived' }
    },
    3
  )
  const unarchive = response.find(x => x.type === 'send')
  if (unarchive?.type !== 'send') throw Error('missing unarchive')
  expect(response.some(x => x.type === 'problem')).toBe(false)
  const request = JSON.parse(Buffer.from(unarchive.bytes).toString())
  expect(request).toMatchObject({
    method: 'thread/unarchive',
    params: { threadId: 'root' }
  })
  apply(request, 4, 'out')
  const ready = apply({ id: request.id, result: { thread: { id: 'root' } } }, 5)
  const retry = ready.find(x => x.type === 'send')
  if (retry?.type !== 'send') throw Error('missing resume retry')
  expect(JSON.parse(Buffer.from(retry.bytes).toString())).toMatchObject({
    method: 'thread/resume',
    params: original.params
  })
})

test('a rejected unloaded turn reloads then retries its exact original prompt', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: {
      thread: 'root',
      settings: { model: 'test', folder: '/', sandbox: 'read-only' }
    }
  })
  const apply = (frame: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
    const item = input(frame, seq)
    if (item.entry.kind !== 'bytes') throw Error('not bytes')
    item.entry.dir = dir
    return provider.agent.fold.apply(state, item.entry, item.ctx).out
  }
  const original = {
    id: 'command/prompt-1/0',
    method: 'turn/start',
    params: { threadId: 'root', input: [{ type: 'text', text: 'hi' }] }
  }
  apply(original, 1, 'out')
  const rejected = apply(
    { id: original.id, error: { code: -32600, message: 'thread not found' } },
    2
  )
  expect(
    rejected.some(
      x => x.type === 'prompt-rejected' || x.type === 'turn-started'
    )
  ).toBe(false)
  const resume = rejected.find(x => x.type === 'send')
  if (resume?.type !== 'send') throw Error('missing reload')
  const request = JSON.parse(Buffer.from(resume.bytes).toString())
  expect(request).toMatchObject({
    method: 'thread/resume',
    params: { threadId: 'root', excludeTurns: true }
  })
  apply(request, 3, 'out')
  const ready = apply({ id: request.id, result: { thread: { id: 'root' } } }, 4)
  const retry = ready.find(x => x.type === 'send')
  if (retry?.type !== 'send') throw Error('missing turn retry')
  expect(JSON.parse(Buffer.from(retry.bytes).toString())).toEqual(original)
})

const turnFrame = (event: 'started' | 'completed', id: string) => ({
  method: `turn/${event}`,
  params: {
    threadId: 'root',
    turn: { id, status: event === 'started' ? 'inProgress' : 'completed' }
  }
})

const itemFrame = (
  event: 'started' | 'completed',
  turnId: string,
  item: { id: string; type: string } & Record<string, unknown>
) => ({ method: `item/${event}`, params: { threadId: 'root', turnId, item } })

const textDelta = (turnId: string, itemId: string, delta: string) => ({
  method: 'item/agentMessage/delta',
  params: { threadId: 'root', turnId, itemId, delta }
})

const mappedEvents = (frames: readonly unknown[]) => {
  const { fold } = codex({ clientName: 'Hyper' }).agent
  const { state } = fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    body: { thread: 'root', settings: {} },
    folder: '/',
    settings: {},
    tools: { tools: [], hash: '' },
    sessionId: 'session' as SessionId,
    incarnation
  })
  return frames.flatMap((frame, index) => {
    const { entry, ctx } = input(frame, index + 1)
    return fold
      .apply(state, entry, ctx)
      .out.flatMap(output =>
        output.type === 'event' || output.type === 'final' ? [output.event] : []
      )
  })
}

test.each([
  false,
  true
])('late text and tool output retain their turn with a running successor=%s', successor => {
  const tool = itemFrame('completed', 'first', {
    type: 'commandExecution',
    id: 'command',
    command: 'pwd',
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: '/work'
  })
  const events = mappedEvents([
    turnFrame('started', 'first'),
    turnFrame('completed', 'first'),
    ...(successor ? [turnFrame('started', 'second')] : []),
    textDelta('first', 'answer', 'late'),
    itemFrame('completed', 'first', {
      type: 'agentMessage',
      id: 'answer',
      text: 'late'
    }),
    tool,
    tool
  ])
  expect(
    events
      .filter(event =>
        [
          'text.delta',
          'text.completed',
          'tool.started',
          'tool.completed'
        ].includes(event.type)
      )
      .map(event => [event.type, event['turnId']])
  ).toEqual([
    ['text.delta', 'first'],
    ['text.completed', 'first'],
    ['tool.started', 'first'],
    ['tool.completed', 'first']
  ])
  expect(events.find(event => event.type === 'tool.completed')).toMatchObject({
    subject: 'pwd',
    output: '/work'
  })
})

test.each([
  { status: 'interrupted', helper: false },
  { status: 'failed', helper: false },
  { status: 'completed', helper: true }
] as const)('open socket call closes when $status turn ends (helper=$helper)', ({
  status,
  helper
}) => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    socketRoot: '/tmp/codex-test-sockets',
    settings: {},
    tools: {
      name: 'app',
      hash: 'h',
      tools: [
        {
          name: 'alpha',
          description: 'a',
          schemaVersion: 1,
          inputSchema: { type: 'object' }
        }
      ]
    },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const std = (frame: unknown, seq: number) => {
    const data = input(frame, seq)
    return provider.agent.fold.apply(state, data.entry, data.ctx).out
  }
  std(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'root-turn' } }
    },
    1
  )
  if (helper)
    std(
      {
        method: 'turn/started',
        params: { threadId: 'helper', turn: { id: 'helper-turn' } }
      },
      2
    )
  const turn = helper ? 'helper-turn' : 'root-turn'
  const thread = helper ? 'helper' : 'root'
  const connection = 'hyper-tools#0' as ConnectionId
  const frame = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'alpha',
      arguments: {},
      _meta: { threadId: thread, 'x-codex-turn-metadata': { turn_id: turn } }
    }
  }
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(JSON.stringify(frame) + '\n'),
    stamp: { seq: 3, wallMs: 3, monoMs: 3, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq: 3,
      byteOffset
    })
  }
  const opened = provider.agent.fold
    .apply(state, entry, ctx)
    .out.find(x => x.type === 'request-opened')
  if (opened?.type !== 'request-opened') throw Error('missing request')
  const out = std(
    {
      method: 'turn/completed',
      params: {
        threadId: thread,
        turn: { id: turn, status, error: null, items: [] }
      }
    },
    4
  )
  expect(
    out.filter(x => x.type === 'event' && x.event.type === 'tool.completed')
  ).toHaveLength(1)
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        status: 'stopped',
        toolCallId: opened.request
      })
    })
  )
  expect(out).toContainEqual({
    type: 'request-closed',
    request: opened.request,
    how: 'turn-ended'
  })
  expect(Object.keys(state.socket.calls)).toHaveLength(0)
  if (!helper) {
    const end = out.find(x => x.type === 'turn-ended' && x.settled)
    expect(end).toMatchObject({ body: { socket: { calls: {} } } })
  }
})

test('recorded Codex helper MCP call keeps its caller for allow and deny policies', async () => {
  const frame = JSON.parse(
    readFileSync(new URL('./helper-mcp-call.fixture', import.meta.url), 'utf8')
  )
  const meta = frame.params._meta
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    socketRoot: '/tmp/codex-test-sockets',
    settings: {},
    tools: {
      name: 'app',
      hash: 'h',
      tools: [
        {
          name: 'alpha',
          description: 'a',
          schemaVersion: 1,
          inputSchema: { type: 'object' }
        }
      ]
    },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: meta.sessionId, settings: {} }
  })
  const connection = 'hyper-tools#0' as ConnectionId
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(JSON.stringify(frame) + '\n'),
    stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq: 1,
      byteOffset
    })
  }
  const opened = provider.agent.fold
    .apply(state, entry, ctx)
    .out.find(x => x.type === 'request-opened')
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'tool-call')
    throw Error('missing call')
  const what = opened.what
  expect(opened.what.origin).toMatchObject({
    helperId: meta.threadId,
    turnId: meta['x-codex-turn-metadata'].turn_id
  })
  let calls = 0
  const make = (helpers: 'allow' | { refuse: string }) =>
    configureTools({
      name: 'app',
      helpers,
      tools: [{ name: 'alpha', description: 'a', input: z.object({}) }],
      call: async () => {
        calls++
        return { text: 'ok' }
      }
    }).run(
      'live' as SessionId,
      opened.request,
      what,
      new AbortController().signal
    )
  expect(await make({ refuse: 'helper denied' })).toEqual({
    text: 'helper denied',
    failed: true
  })
  expect(calls).toBe(0)
  expect(await make('allow')).toEqual({ text: 'ok', failed: false })
  expect(calls).toBe(1)
})

test('a late terminal id for the stopped turn is terminated once and the earlier turn is left alone', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const apply = (frame: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
    const item = input(frame, seq)
    return provider.agent.fold.apply(
      state,
      { ...item.entry, dir } as RecordEntry,
      item.ctx
    ).out
  }
  const start = (turn: string, seq: number) =>
    apply(
      {
        method: 'turn/started',
        params: { threadId: 'root', turn: { id: turn } }
      },
      seq
    )
  const command = (turn: string, id: string, processId: string) => ({
    method: 'item/started',
    params: {
      threadId: 'root',
      turnId: turn,
      item: {
        type: 'commandExecution',
        id,
        command: 'sleep 25',
        status: 'inProgress',
        processId,
        exitCode: null,
        aggregatedOutput: null
      }
    }
  })
  start('earlier', 1)
  apply(command('earlier', 'old', 'old-pid'), 2)
  apply(
    {
      method: 'turn/completed',
      params: {
        threadId: 'root',
        turn: { id: 'earlier', status: 'completed', error: null, items: [] }
      }
    },
    3
  )
  start('current', 4)
  const note = input({}, 5)
  provider.agent.fold.apply(
    state,
    {
      kind: 'note',
      opId: 'test-note',
      bytes: Buffer.from(
        JSON.stringify({
          type: 'interrupt-intent',
          reason: 'stop',
          commandId: 'stop'
        })
      ),
      stamp: note.entry.stamp
    } as RecordEntry,
    note.ctx
  )
  apply(
    {
      id: 'interrupt',
      method: 'turn/interrupt',
      params: { threadId: 'root', turnId: 'current' }
    },
    6,
    'out'
  )
  apply({ id: 'interrupt', result: {} }, 7)
  const end = apply(
    {
      method: 'turn/completed',
      params: {
        threadId: 'root',
        turn: { id: 'current', status: 'interrupted', error: null, items: [] }
      }
    },
    8
  )
  expect(end).not.toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({ type: 'tool.completed' })
    })
  )
  const late = apply(command('current', 'new', 'new-pid'), 9)
  const sent = late.filter(x => x.type === 'send')
  expect(sent).toHaveLength(1)
  const frame = JSON.parse(Buffer.from(sent[0]!.bytes).toString())
  expect(frame).toMatchObject({
    method: 'thread/backgroundTerminals/terminate',
    params: { threadId: 'root', processId: 'new-pid' }
  })
  const confirmed = apply({ id: frame.id, result: { terminated: true } }, 10)
  expect(
    confirmed.filter(
      x => x.type === 'event' && x.event.type === 'tool.completed'
    )
  ).toHaveLength(1)
  expect(confirmed).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        toolCallId: 'new',
        status: 'stopped'
      })
    })
  )
  const lateCompletion = apply(
    {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'current',
        item: {
          ...command('current', 'new', 'new-pid').params.item,
          status: 'failed',
          exitCode: -1
        }
      }
    },
    11
  )
  expect(
    lateCompletion.filter(
      x => x.type === 'event' && x.event.type === 'tool.completed'
    )
  ).toHaveLength(0)
})

test('reattach replays the interrupt and a later terminal id with the same termination action', () => {
  const run = () => {
    const provider = codex({ clientName: 'Hyper' })
    const { state } = provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] },
      sessionId: 'live' as SessionId,
      incarnation,
      body: { thread: 'root', settings: {} }
    })
    const apply = (frame: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
      const item = input(frame, seq)
      return provider.agent.fold.apply(
        state,
        { ...item.entry, dir } as RecordEntry,
        item.ctx
      ).out
    }
    apply(
      {
        method: 'turn/started',
        params: { threadId: 'root', turn: { id: 'turn' } }
      },
      1
    )
    const note = input({}, 2)
    provider.agent.fold.apply(
      state,
      {
        kind: 'note',
        opId: 'test-note',
        bytes: Buffer.from(
          JSON.stringify({
            type: 'interrupt-intent',
            reason: 'stop',
            commandId: 'stop'
          })
        ),
        stamp: note.entry.stamp
      } as RecordEntry,
      note.ctx
    )
    apply(
      {
        id: 'interrupt',
        method: 'turn/interrupt',
        params: { threadId: 'root', turnId: 'turn' }
      },
      3,
      'out'
    )
    apply({ id: 'interrupt', result: {} }, 4)
    apply(
      {
        method: 'turn/completed',
        params: {
          threadId: 'root',
          turn: { id: 'turn', status: 'interrupted', error: null, items: [] }
        }
      },
      5
    )
    return apply(
      {
        method: 'item/started',
        params: {
          threadId: 'root',
          turnId: 'turn',
          item: {
            type: 'commandExecution',
            id: 'cmd',
            command: 'sleep 25',
            status: 'inProgress',
            processId: 'terminal-1',
            exitCode: null,
            aggregatedOutput: ''
          }
        }
      },
      6
    ).filter(x => x.type === 'send')
  }
  const first = run()
  expect(first).toHaveLength(1)
  expect(run()).toEqual(first)
})

test('an open background command survives later settled boundaries and reattach', () => {
  const provider = codex({ clientName: 'Hyper' })
  const initial = (body: Body) =>
    provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] },
      sessionId: 'live' as SessionId,
      incarnation,
      body
    }).state
  let state = initial({ thread: 'root', settings: {} })
  const apply = (frame: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
    const item = input(frame, seq)
    return provider.agent.fold.apply(
      state,
      { ...item.entry, dir } as RecordEntry,
      item.ctx
    ).out
  }
  const start = (turn: string, seq: number) =>
    apply(
      {
        method: 'turn/started',
        params: { threadId: 'root', turn: { id: turn } }
      },
      seq
    )
  const finish = (turn: string, seq: number) =>
    apply(
      {
        method: 'turn/completed',
        params: {
          threadId: 'root',
          turn: { id: turn, status: 'completed', error: null, items: [] }
        }
      },
      seq
    )
  start('first', 1)
  const item = {
    type: 'commandExecution',
    id: 'cmd',
    command: 'sleep 25',
    status: 'inProgress',
    processId: 'terminal-1',
    exitCode: null,
    aggregatedOutput: ''
  }
  apply(
    {
      method: 'item/started',
      params: { threadId: 'root', turnId: 'first', item }
    },
    2
  )
  let body: Body = { thread: null, settings: {} }
  for (const [turn, seq] of [
    ['first', 3],
    ['second', 5],
    ['third', 7]
  ] as const) {
    if (turn !== 'first') start(turn, seq - 1)
    const end = finish(turn, seq).find(
      x => x.type === 'turn-ended' && x.settled
    )
    expect(end).toBeDefined()
    if (end?.type === 'turn-ended' && end.settled) body = end.body
  }
  state = initial(body)
  start('fourth', 8)
  const note = input({}, 9)
  provider.agent.fold.apply(
    state,
    {
      kind: 'note',
      opId: 'test-note',
      bytes: Buffer.from(
        JSON.stringify({
          type: 'interrupt-intent',
          reason: 'stop',
          commandId: 'stop'
        })
      ),
      stamp: note.entry.stamp
    } as RecordEntry,
    note.ctx
  )
  apply(
    {
      id: 'interrupt',
      method: 'turn/interrupt',
      params: { threadId: 'root', turnId: 'fourth' }
    },
    10,
    'out'
  )
  expect(
    apply({ id: 'interrupt', result: {} }, 11).filter(x => x.type === 'send')
  ).toHaveLength(0)
  const output = apply(
    {
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'root',
        turnId: 'first',
        itemId: 'cmd',
        delta: 'late output'
      }
    },
    12
  )
  expect(output).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.output',
        turnId: 'first',
        text: 'late output'
      })
    })
  )
  const completed = apply(
    {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'first',
        item: {
          ...item,
          status: 'completed',
          exitCode: 0,
          aggregatedOutput: 'late output'
        }
      }
    },
    13
  )
  expect(completed).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        turnId: 'first',
        status: 'completed',
        output: 'late output'
      })
    })
  )
})

test('recorded 0.177.4 null-processId approval stop closes from the vendor completion', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const apply = (frame: unknown, seq: number) => {
    const item = input(frame, seq)
    return provider.agent.fold.apply(state, item.entry, item.ctx).out
  }
  apply(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn' } }
    },
    1
  )
  // From a real 0.177.4 Stop with approval open; IDs and command are anonymized.
  const item = {
    type: 'commandExecution',
    id: 'cmd',
    command: 'echo hi',
    source: 'agent',
    status: 'inProgress',
    processId: null,
    exitCode: null,
    aggregatedOutput: null
  }
  apply(
    {
      method: 'item/started',
      params: { threadId: 'root', turnId: 'turn', item }
    },
    2
  )
  const note = input({}, 3)
  provider.agent.fold.apply(
    state,
    {
      kind: 'note',
      opId: 'stop-note',
      bytes: Buffer.from(
        JSON.stringify({
          type: 'interrupt-intent',
          reason: 'stop',
          commandId: 'stop'
        })
      ),
      stamp: note.entry.stamp
    } as RecordEntry,
    note.ctx
  )
  const completed = apply(
    {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn',
        item: { ...item, status: 'declined' }
      }
    },
    4
  )
  expect(completed).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        toolCallId: 'cmd',
        status: 'stopped'
      })
    })
  )
  const turn = apply(
    {
      method: 'turn/completed',
      params: {
        threadId: 'root',
        turn: { id: 'turn', status: 'interrupted', error: null, items: [] }
      }
    },
    5
  )
  expect(
    turn.filter(x => x.type === 'event' && x.event.type === 'tool.completed')
  ).toHaveLength(0)
})

test.each([
  false,
  true
])('recorded late command output keeps its original turn after reattach=%s', reattach => {
  const provider = codex({ clientName: 'Hyper' })
  const initial = (body: Body) =>
    provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] },
      sessionId: 'live' as SessionId,
      incarnation,
      body
    }).state
  let state = initial({ thread: 'root', settings: {} })
  const apply = (frame: unknown, seq: number) => {
    const x = input(frame, seq)
    return provider.agent.fold.apply(state, x.entry, x.ctx).out
  }
  const command = {
    type: 'commandExecution',
    id: 'cmd',
    command: 'sleep 10; echo LATE_OUTPUT',
    status: 'inProgress',
    processId: 'terminal',
    exitCode: null,
    aggregatedOutput: null
  }
  apply(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn' } }
    },
    1
  )
  apply(
    {
      method: 'item/started',
      params: { threadId: 'root', turnId: 'turn', item: command }
    },
    2
  )
  const end = apply(
    {
      method: 'turn/completed',
      params: {
        threadId: 'root',
        turn: { id: 'turn', status: 'completed', error: null, items: [] }
      }
    },
    3
  ).find(x => x.type === 'turn-ended' && x.settled)
  if (end?.type !== 'turn-ended' || !end.settled)
    throw Error('missing settled body')
  if (reattach) state = initial(end.body)
  // The output notification follows the turn completion in the live 0.177.4 capture.
  const delta = apply(
    {
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'root',
        turnId: 'turn',
        itemId: 'cmd',
        delta: 'LATE_OUTPUT\n'
      }
    },
    4
  )
  expect(delta).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.output',
        turnId: 'turn',
        itemId: 'cmd',
        text: 'LATE_OUTPUT\n'
      })
    })
  )
  const completed = apply(
    {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn',
        item: {
          ...command,
          status: 'completed',
          exitCode: 0,
          aggregatedOutput: 'LATE_OUTPUT\n'
        }
      }
    },
    5
  )
  expect(
    completed.filter(
      x => x.type === 'event' && x.event.type === 'tool.completed'
    )
  ).toEqual([
    expect.objectContaining({
      event: expect.objectContaining({
        turnId: 'turn',
        itemId: 'cmd',
        status: 'completed',
        output: 'LATE_OUTPUT\n'
      })
    })
  ])
})

test('only an unambiguously unprompted root turn is marked as vendor-started', () => {
  const provider = codex({ clientName: 'Hyper' })
  expect(provider.support.vendorTurns).toBe(true)
  const initial = () =>
    provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] },
      sessionId: 'live' as SessionId,
      incarnation,
      body: { thread: 'root', settings: {} }
    }).state
  const state = initial()
  const vendor = input(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'vendor' } }
    },
    1
  )
  expect(
    provider.agent.fold.apply(state, vendor.entry, vendor.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: {
        type: 'turn.started',
        turnId: 'vendor',
        startedBy: { kind: 'vendor' }
      }
    })
  )
  const pending = initial()
  const request = input(promptRpc, 2)
  provider.agent.fold.apply(
    pending,
    { ...request.entry, dir: 'out' } as RecordEntry,
    request.ctx
  )
  const start = input(promptStarted, 3)
  const event = provider.agent.fold
    .apply(pending, start.entry, start.ctx)
    .out.find(x => x.type === 'event' && x.event.type === 'turn.started')
  expect(event).toMatchObject({
    type: 'event',
    event: { type: 'turn.started', turnId: 'remember-turn' }
  })
  if (event?.type !== 'event') throw Error('missing turn start')
  expect(event.event).not.toHaveProperty('startedBy')
  const reply = input(promptReply, 4)
  expect(
    provider.agent.fold.apply(pending, reply.entry, reply.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'turn-started',
      turnId: 'remember-turn',
      commandId: 'remember',
      attributionOnly: true
    })
  )
})

test('an ambiguous steer error is not proof of non-delivery', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: { model: 'test', folder: '/' } }
  })
  const sent = input(
    {
      id: 'command/steer/0',
      method: 'turn/steer',
      params: {
        threadId: 'root',
        expectedTurnId: 'turn',
        input: [{ type: 'text', text: 'hello' }]
      }
    },
    1
  )
  if (sent.entry.kind !== 'bytes') throw Error('expected bytes')
  sent.entry.dir = 'out'
  provider.agent.fold.apply(state, sent.entry, sent.ctx)
  const reply = input(
    {
      id: 'command/steer/0',
      error: { code: -32603, message: 'fixture transport error' }
    },
    2
  )
  const result = provider.agent.fold.apply(state, reply.entry, reply.ctx).out
  expect(
    result.some(
      item => item.type === 'steer-result' && item.outcome === 'missed'
    )
  ).toBe(false)
})

test.each([
  'app',
  'acme_tools'
])('a socket-delivered MCP call hides the native item after selecting %s', server => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    socketRoot: '/tmp/codex-test-sockets',
    settings: {},
    tools: {
      name: server,
      hash: 'h',
      tools: [
        {
          name: 'alpha',
          description: 'a',
          schemaVersion: 1,
          inputSchema: { type: 'object' }
        }
      ]
    },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const connection = 'hyper-tools#0' as ConnectionId
  const frame = {
    id: 1,
    method: 'tools/call',
    params: {
      name: 'alpha',
      arguments: {},
      _meta: {
        callId: 'item',
        itemId: 'different-model-item',
        threadId: 'root',
        'x-codex-turn-metadata': { turn_id: 'turn' }
      }
    }
  }
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(JSON.stringify(frame) + '\n'),
    stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq: 1,
      byteOffset
    })
  }
  const socket = provider.agent.fold.apply(state, entry, ctx).out
  expect(
    socket.filter(x => x.type === 'event' && x.event.type === 'tool.started')
  ).toHaveLength(1)
  expect(socket).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.started',
        nativeName: `${server}__alpha`
      })
    })
  )
  const native = input(
    {
      method: 'item/completed',
      params: {
        threadId: 'root',
        turnId: 'turn',
        item: {
          type: 'mcpToolCall',
          id: 'item',
          server,
          tool: 'alpha',
          status: 'failed',
          arguments: {},
          result: { content: [] },
          error: { message: 'failed in host' }
        }
      }
    },
    2
  )
  const out = provider.agent.fold.apply(state, native.entry, native.ctx).out
  expect(
    out.some(
      x =>
        x.type === 'event' &&
        (x.event.type === 'tool.started' || x.event.type === 'tool.completed')
    )
  ).toBe(false)
})

test('recorded 0.177.4 systemError precedes the structured bad-model failure', () => {
  const frames = JSON.parse(
    readFileSync(new URL('./bad-model-0.177.4.json', import.meta.url), 'utf8')
  ) as unknown[]
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const start = input(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn' } }
    },
    1
  )
  provider.agent.fold.apply(state, start.entry, start.ctx)
  const outputs = frames.flatMap((frame, index) => {
    const x = input(frame, index + 2)
    return provider.agent.fold.apply(state, x.entry, x.ctx).out
  })
  expect(
    outputs.filter(x => x.type === 'event' && x.event.type === 'turn.completed')
  ).toEqual([
    expect.objectContaining({
      event: expect.objectContaining({
        outcome: 'failed',
        failure: expect.objectContaining({
          kind: 'model-unavailable',
          vendorCode: 'modelNotFound'
        })
      })
    })
  ])
})

test.each([
  [true, false]
])('a late async answer reply does not reactivate its completed turn (later: %s, start reported: %s)', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  state.asyncAnswers['answer'] = { request: 'question', text: 'yes' }
  const send = input(
    {
      id: 'command/answer/0',
      method: 'turn/start',
      params: { threadId: 'root' }
    },
    1
  )
  provider.agent.fold.apply(
    state,
    { ...send.entry, dir: 'out' } as RecordEntry,
    {
      ...send.ctx,
      anchorAt: offset => ({ ...send.ctx.anchorAt(offset), dir: 'out' })
    }
  )
  const ended = input(
    {
      method: 'turn/completed',
      params: { threadId: 'root', turn: { id: 'T', status: 'completed' } }
    },
    3
  )
  provider.agent.fold.apply(state, ended.entry, ended.ctx)
  {
    const next = input(
      {
        method: 'turn/started',
        params: { threadId: 'root', turn: { id: 'U' } }
      },
      4
    )
    provider.agent.fold.apply(state, next.entry, next.ctx)
    const done = input(
      {
        method: 'turn/completed',
        params: { threadId: 'root', turn: { id: 'U', status: 'completed' } }
      },
      5
    )
    provider.agent.fold.apply(state, done.entry, done.ctx)
  }
  const reply = input(
    { id: 'command/answer/0', result: { turn: { id: 'T' } } },
    6
  )
  const result = provider.agent.fold.apply(state, reply.entry, reply.ctx)
  expect(result.out).toContainEqual({
    type: 'turn-started',
    turnId: 'T',
    commandId: 'answer',
    attributionOnly: true
  })
  expect(state.turn).toBeNull()
})

test('direct Codex tool calls retain the selected variant ID', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    socketRoot: '/tmp/codex-test-sockets',
    settings: {},
    tools: {
      hash: 'variant',
      tools: [
        {
          id: 'worker',
          name: 'preferences',
          description: '',
          schemaVersion: 1,
          inputSchema: { type: 'object' }
        }
      ]
    },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const start = input(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn' } }
    },
    1
  )
  provider.agent.fold.apply(state, start.entry, start.ctx)
  const call = input(
    {
      id: 1,
      method: 'item/tool/call',
      params: {
        threadId: 'root',
        turnId: 'turn',
        callId: 'call',
        tool: 'preferences',
        arguments: {}
      }
    },
    2
  )
  expect(
    provider.agent.fold.apply(state, call.entry, call.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({
        kind: 'tool-call',
        tool: 'preferences',
        toolId: 'worker'
      })
    })
  )
})

test('a rejected steer is not retained in the stopped turn body', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: testSessionId,
    incarnation,
    body: { thread: 'root', settings: {} }
  })
  const emit = (frame: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
    const { entry, ctx } = input(frame, seq)
    if (entry.kind !== 'bytes') throw new Error('Expected bytes')
    return provider.agent.fold.apply(state, { ...entry, dir }, ctx).out
  }
  emit(
    {
      method: 'turn/started',
      params: { threadId: 'root', turn: { id: 'turn' } }
    },
    1
  )
  emit(
    {
      id: 'command/rejected/0',
      method: 'turn/steer',
      params: {
        threadId: 'root',
        expectedTurnId: 'turn',
        clientUserMessageId: 'rejected',
        input: []
      }
    },
    2,
    'out'
  )
  emit(
    { id: 'command/rejected/0', error: { code: -32602, message: 'refused' } },
    3
  )
  emit(
    {
      id: 'command/accepted/0',
      method: 'turn/steer',
      params: {
        threadId: 'root',
        expectedTurnId: 'turn',
        clientUserMessageId: 'accepted',
        input: []
      }
    },
    4,
    'out'
  )
  emit({ id: 'command/accepted/0', result: {} }, 5)
  const { entry, ctx } = input({}, 6)
  provider.agent.fold.apply(
    state,
    {
      kind: 'note',
      opId: opId.note(incarnation, 'interrupt-intent', 'stop'),
      bytes: Buffer.from(
        JSON.stringify({
          type: 'interrupt-intent',
          reason: 'stop',
          commandId: 'stop'
        })
      ),
      stamp: entry.stamp
    },
    ctx
  )
  const out = emit(
    {
      method: 'turn/completed',
      params: { threadId: 'root', turn: { id: 'turn', status: 'interrupted' } }
    },
    7
  )
  const ended = out.find(item => item.type === 'turn-ended' && item.settled)
  if (ended?.type !== 'turn-ended' || !ended.settled)
    throw new Error('Missing turn body')
  expect(ended.body.stoppedSteers).toEqual({ accepted: 'turn' })
  expect(state.steers['rejected']).toBeUndefined()
})

test('a closed host-tools connection asks Codex to reload its MCP servers', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    socketRoot: '/tmp/codex-test-sockets',
    settings: {},
    tools: { name: 'app', hash: 'h', tools: [] },
    sessionId: 'live' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: {} }
  })
  const close = (connection: ConnectionId, seq: number) =>
    provider.agent.fold
      .apply(
        state,
        {
          kind: 'connection-closed',
          connection,
          stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
        },
        {
          incarnation,
          startByte: 0,
          anchorAt: byteOffset => ({
            incarnation,
            connection,
            dir: 'in',
            seq,
            byteOffset
          })
        }
      )
      .out.flatMap(x =>
        x.type === 'send'
          ? [JSON.parse(Buffer.from(x.bytes).toString('utf8'))]
          : []
      )
  expect(close('hyper-tools#0' as ConnectionId, 1)).toEqual([
    { id: 'hyper/mcp-reload/hyper-tools#0', method: 'config/mcpServer/reload' }
  ])
  expect(close('stdio#0' as ConnectionId, 2)).toEqual([])
})
