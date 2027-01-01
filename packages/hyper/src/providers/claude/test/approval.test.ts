import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import { expect, test } from 'vitest'
import { writeEventSchema } from '../../../events/schema.js'
import { answerClaudeApproval, mapClaudeApproval } from '../approval.js'
import { required } from './required.js'

const suggestions: PermissionUpdate[] = [
  {
    type: 'addRules',
    rules: [{ toolName: 'Bash', ruleContent: 'echo hi' }],
    behavior: 'allow',
    destination: 'session'
  },
  {
    type: 'replaceRules',
    rules: [{ toolName: 'Read', ruleContent: 'a\nb' }],
    behavior: 'ask',
    destination: 'projectSettings'
  },
  {
    type: 'removeRules',
    rules: [{ toolName: 'Edit' }],
    behavior: 'deny',
    destination: 'userSettings'
  },
  { type: 'setMode', mode: 'auto', destination: 'session' },
  {
    type: 'addDirectories',
    directories: ['/tmp/a', '/tmp/雪'],
    destination: 'localSettings'
  },
  { type: 'removeDirectories', directories: ['/tmp/a'], destination: 'cliArg' }
]
const options = {
  signal: new AbortController().signal,
  toolUseID: 'tool-1',
  requestId: 'sdk-request',
  suggestions
}

test('every Claude suggestion is offered and returned unchanged', () => {
  const event = required(
    mapClaudeApproval({
      requestId: 'stable',
      turnId: 'turn-1',
      tool: 'Bash',
      toolInput: { command: 'echo hi' },
      options
    })
  )
  expect(event.choices.map(choice => choice.id)).toEqual([
    'approve-once',
    'decline',
    ...suggestions.map((_, i) => `suggestion-${i + 1}`)
  ])
  expect(event.choices.every(choice => choice.unavailable === undefined)).toBe(
    true
  )
  expect(event.request).toEqual({
    toolName: 'Bash',
    toolInput: { command: 'echo hi' },
    options: { toolUseID: 'tool-1', requestId: 'sdk-request', suggestions }
  })
  writeEventSchema.parse({
    ...event,
    formatVersion: 1,
    id: 'event',
    sessionId: 'session',
    at: 1
  })
  for (const [i, suggestion] of suggestions.entries()) {
    const answer = required(
      answerClaudeApproval({
        choiceId: `suggestion-${i + 1}`,
        toolUseID: 'tool-1',
        toolInput: { command: 'echo hi' },
        suggestions
      })
    )
    expect(answer.reply).toMatchObject({
      behavior: 'allow',
      updatedInput: { command: 'echo hi' },
      updatedPermissions: [suggestion]
    })
  }
})

test("a decline's note is the denial's message, unchanged", () => {
  const decline = (note?: string) =>
    required(
      answerClaudeApproval({
        choiceId: 'decline',
        toolUseID: 'tool-1',
        toolInput: {},
        ...(note === undefined ? {} : { note })
      })
    ).reply
  expect(decline(' keep it\n')).toMatchObject({
    behavior: 'deny',
    message: ' keep it\n'
  })
  expect(decline()).toMatchObject({ message: 'User declined tool execution.' })
})

test.each([
  'elicitation',
  'future-callback'
])('%s receives the raw reply', async name => {
  const { claude } = await import('../index.js')
  const { FakeKeeper, incarnation, stdio } = await import(
    '../../../test/fake-keeper.js'
  )
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as never,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  const input = {
    request: {
      mode: 'form',
      message: 'Enter a value',
      requestedSchema: { type: 'object' }
    },
    options: { serverName: 'example' }
  }
  keeper.inbound(
    `${JSON.stringify({ kind: 'callback', id: 'elicit', name, input })}\n`
  )
  const entry = keeper.record.at(-1)
  if (entry?.kind !== 'bytes') throw new Error('missing entry')
  const output = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: entry.stamp.seq,
      byteOffset
    })
  }).out
  const opened = output.find(item => item.type === 'request-opened')
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'approval')
    throw new Error('elicitation missing')
  expect(opened.what.subject).toMatchObject({
    request: input,
    subject: {
      kind: 'other',
      title: name === 'elicitation' ? 'Enter a value' : name
    }
  })
  // Hyper invents no choices for a callback it does not know.
  if (name === 'future-callback')
    expect(opened.what.subject).toMatchObject({ choices: [] })
  const response = { action: 'accept', content: { value: '雪' } }
  const encoded = bundle.agent.driver.encode(
    state,
    { type: 'answer', request: opened.request, answer: { response } },
    'answer'
  )
  if (!Array.isArray(encoded)) throw new Error('answer refused')
  expect(
    JSON.parse(Buffer.from(required(encoded[0]).bytes).toString())
  ).toEqual({
    kind: 'callback-result',
    id: 'elicit',
    name,
    result: response
  })
})

test('fold forwards suggestions, unknown requests and raw SDK responses', async () => {
  const { claude } = await import('../index.js')
  const { FakeKeeper, incarnation, stdio } = await import(
    '../../../test/fake-keeper.js'
  )
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as never,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn-1'
  const feed = (frame: unknown) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)
    if (entry?.kind !== 'bytes') throw new Error('missing entry')
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      })
    }).out
  }
  const open = (id: string, toolName: string) => {
    const out = feed({
      kind: 'callback',
      id,
      name: 'permission',
      input: {
        toolName,
        toolInput: { plan: 'Full plan' },
        options: { toolUseID: `tool-${id}`, suggestions }
      }
    })
    const request = out.find(item => item.type === 'request-opened')
    if (request?.type !== 'request-opened' || request.what.kind !== 'approval')
      throw new Error('approval missing')
    expect(out.some(item => item.type === 'send')).toBe(false)
    return request
  }
  for (const [i, suggestion] of suggestions.entries()) {
    const request = open(`suggestion-${i}`, 'UnknownTool')
    const encoded = bundle.agent.driver.encode(
      state,
      {
        type: 'answer',
        request: request.request,
        answer: `suggestion-${i + 1}`
      },
      `answer-${i}`
    )
    if (!Array.isArray(encoded)) throw new Error('answer refused')
    expect(
      JSON.parse(Buffer.from(required(encoded[0]).bytes).toString())
    ).toMatchObject({
      result: { behavior: 'allow', updatedPermissions: [suggestion] }
    })
  }
  const request = open('raw', 'UnknownTool')
  const response = {
    behavior: 'allow',
    updatedInput: { arbitrary: '雪' }
  }
  const encoded = bundle.agent.driver.encode(
    state,
    { type: 'answer', request: request.request, answer: { response } },
    'raw-answer'
  )
  if (!Array.isArray(encoded)) throw new Error('answer refused')
  expect(
    JSON.parse(Buffer.from(required(encoded[0]).bytes).toString())['result']
  ).toEqual(response)
  const failure = {
    code: 'claude-rejected',
    message: 'original vendor rejection',
    detail: { vendor: 'original' }
  }
  expect(
    feed({
      kind: 'callback-disposition',
      id: 'raw',
      status: 'rejected',
      failure
    })
  ).toContainEqual({
    type: 'reply-disposition',
    request: request.request,
    status: 'rejected',
    failure
  })
})

// The requests Claude Code 2.1.358 passed on, and the replies it took.
const form = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Your name' },
    count: { type: 'integer', minimum: 1, maximum: 5 }
  },
  required: ['name', 'count']
}
const content = { name: 'Ada', count: 2 }
test.each([
  [
    'a form',
    { mode: 'form', requestedSchema: form },
    form,
    { choiceId: 'accept', content },
    { action: 'accept', content }
  ],
  [
    'a form with no fields',
    { mode: 'form', requestedSchema: { type: 'object', properties: {} } },
    undefined,
    'accept',
    { action: 'accept' }
  ],
  [
    'a link',
    { mode: 'url', url: 'http://127.0.0.1:9/probe', elicitationId: 'el-1' },
    undefined,
    'accept',
    { action: 'accept' }
  ],
  [
    'a declined form',
    { mode: 'form', requestedSchema: form },
    form,
    'decline',
    { action: 'decline' }
  ],
  [
    'a cancelled form',
    { mode: 'form', requestedSchema: form },
    form,
    'cancel',
    { action: 'cancel' }
  ]
])('an MCP server asking for input: %s', async (_what, asked, contentSchema, answer, result) => {
  const { claude } = await import('../index.js')
  const { FakeKeeper, incarnation, stdio } = await import(
    '../../../test/fake-keeper.js'
  )
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as never,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  const request = { serverName: 'probe', message: 'Fill this in', ...asked }
  keeper.inbound(
    `${JSON.stringify({ kind: 'callback', id: 'elicit', name: 'elicitation', input: { request, options: { requestId: 'r' } } })}\n`
  )
  const entry = keeper.record.at(-1)
  if (entry?.kind !== 'bytes') throw new Error('missing entry')
  const opened = bundle.agent.fold
    .apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      })
    })
    .out.find(item => item.type === 'request-opened')
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'approval')
    throw new Error('elicitation missing')
  expect(opened.what.subject).toMatchObject({
    choices: [
      { id: 'accept', effect: 'approve', scope: 'once' },
      { id: 'decline', effect: 'decline', scope: 'once' },
      { id: 'cancel', effect: 'cancel', scope: 'once' }
    ]
  })
  expect(
    (opened.what.subject as { choices: { contentSchema?: unknown }[] })
      .choices[0]?.contentSchema
  ).toEqual(contentSchema)
  const encoded = bundle.agent.driver.encode(
    state,
    { type: 'answer', request: opened.request, answer },
    'answer'
  )
  if (!Array.isArray(encoded)) throw new Error('answer refused')
  expect(
    JSON.parse(Buffer.from(required(encoded[0]).bytes).toString())
  ).toEqual({
    kind: 'callback-result',
    id: 'elicit',
    name: 'elicitation',
    result
  })
})
