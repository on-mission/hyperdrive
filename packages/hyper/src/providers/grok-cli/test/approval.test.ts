import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry,
  RequestId
} from '../../../keeper/record.js'
import type { ApprovalAnswer } from '../../../providers/contract.js'
import { grok } from '../index.js'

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

const apply = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  item: RecordEntry
) =>
  provider.agent.fold.apply(state, item, {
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

const started = () => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  state = apply(
    state,
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'initialize',
      method: 'initialize',
      params: {}
    })
  ).state
  state = apply(
    state,
    entry(2, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  ).state
  state = apply(
    state,
    entry(3, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: {}
    })
  ).state
  state = apply(
    state,
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  ).state
  state = apply(
    state,
    entry(5, 'out', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      method: 'session/prompt',
      params: {}
    })
  ).state
  return state
}

const permission = {
  jsonrpc: '2.0',
  id: 0,
  method: 'session/request_permission',
  params: {
    sessionId: 'vendor-1',
    toolCall: {
      toolCallId: 'call-1',
      kind: 'execute',
      title: 'rm -f scratch.tmp',
      rawInput: { command: 'rm -f scratch.tmp', cwd: '/work' }
    },
    options: [
      { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
      { optionId: 'reject-once', kind: 'reject_once' },
      { optionId: 'reject-always', kind: 'reject_always' }
    ]
  }
}

test('a permission request is passed on with Grok’s choices', () => {
  const opened = apply(started(), entry(6, 'in', permission))
  const request = opened.out.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened' || request.what.kind !== 'approval')
    throw new Error('approval was not opened')
  expect(request.what.subject).toMatchObject({
    type: 'approval.requested',
    subject: { kind: 'command', command: 'rm -f scratch.tmp', cwd: '/work' },
    toolCallId: 'call-1',
    choices: [
      { id: 'allow-once', effect: 'approve', scope: 'once' },
      {
        id: 'allow-always',
        effect: 'approve',
        scope: 'saved',
        remembers: 'Allow always'
      },
      { id: 'reject-once', effect: 'decline', scope: 'once', takesNote: true },
      {
        id: 'reject-always',
        effect: 'decline',
        scope: 'saved',
        remembers: 'reject_always'
      }
    ]
  })
  expect(request.what.subject).toMatchObject({ request: permission })
  expect(opened.out.some(item => item.type === 'send')).toBe(false)

  const before = structuredClone(opened.state.pending)
  const encoded = provider.agent.driver.encode(
    opened.state,
    { type: 'answer', request: request.request, answer: 'allow-once' },
    'answer'
  )
  expect(opened.state.pending).toEqual(before)
  if (!Array.isArray(encoded)) throw new Error('answer was refused')
  const reply = JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString())
  expect(reply).toEqual({
    jsonrpc: '2.0',
    id: 0,
    result: { outcome: { outcome: 'selected', optionId: 'allow-once' } }
  })

  // A reject's note travels in the reply's own `_meta`, beside `outcome`.
  const noted = provider.agent.driver.encode(
    opened.state,
    {
      type: 'answer',
      request: request.request,
      answer: { choiceId: 'reject-once', note: 'rename it instead' }
    },
    'noted'
  )
  if (!Array.isArray(noted)) throw new Error('noted answer was refused')
  expect(JSON.parse(Buffer.from(noted[0]?.bytes ?? []).toString())).toEqual({
    jsonrpc: '2.0',
    id: 0,
    result: {
      outcome: { outcome: 'selected', optionId: 'reject-once' },
      _meta: { followup_message: 'rename it instead' }
    }
  })

  const closed = apply(opened.state, entry(7, 'out', reply))
  expect(closed.out).toContainEqual({
    type: 'request-closed',
    request: request.request,
    how: 'answered'
  })
  expect(closed.state.pending).toEqual({})
})

test('saved, session and unknown choices keep Grok’s own option', () => {
  const sessionName = 'Allow edits in this folder and memory for this session'
  const alwaysName = 'Always allow: cargo test'
  const neverName = 'never allow: rm -f scratch.tmp'
  const yes = { optionId: 'yes', kind: 'allow', name: 'Yes' }
  const opened = apply(
    started(),
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/request_permission',
      params: {
        title: 'edit a file',
        options: [
          { optionId: 'edits', kind: 'allow_always', name: sessionName },
          yes,
          { optionId: 'persist', kind: 'custom', name: alwaysName },
          { optionId: 'never', name: neverName }
        ]
      }
    })
  )
  const request = opened.out.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened' || request.what.kind !== 'approval')
    throw new Error('approval was not opened')
  expect(request.what.subject).toMatchObject({
    choices: [
      {
        id: 'edits',
        effect: 'approve',
        scope: 'session',
        remembers: sessionName
      },
      {
        id: 'yes',
        effect: 'approve',
        scope: 'vendor',
        remembers: JSON.stringify(yes)
      },
      {
        id: 'persist',
        effect: 'approve',
        scope: 'saved',
        remembers: alwaysName
      },
      {
        id: 'never',
        effect: 'decline',
        scope: 'saved',
        remembers: neverName
      }
    ]
  })
})

test('one Grok ask is one question event; the answer goes back as arrays keyed by question text', () => {
  const ask = {
    jsonrpc: '2.0',
    id: 3,
    method: '_x.ai/ask_user_question',
    params: {
      sessionId: 'vendor-1',
      toolCallId: 'ask-1',
      questions: [
        { question: 'Which option?', options: ['yes', 'no'] },
        {
          question: 'Which days?',
          options: [
            { label: 'Mon', description: 'Monday' },
            { label: 'Tue' },
            { label: 'Wed' }
          ],
          multiSelect: true
        }
      ]
    }
  }
  const opened = apply(started(), entry(6, 'in', ask))
  const questions = opened.out.filter(
    item => item.type === 'request-opened' && item.what.kind === 'question'
  )
  expect(questions).toHaveLength(1)
  const [question] = questions
  if (question?.type !== 'request-opened') throw new Error('no question')
  expect(question.what).toMatchObject({
    kind: 'question',
    question: {
      type: 'question',
      questionId: question.request,
      request: ask,
      questions: [
        {
          id: '1',
          text: 'Which option?',
          options: [{ label: 'yes' }, { label: 'no' }],
          multiSelect: false,
          allowsText: true
        },
        {
          id: '2',
          text: 'Which days?',
          options: [
            { label: 'Mon', description: 'Monday' },
            { label: 'Tue' },
            { label: 'Wed' }
          ],
          multiSelect: true,
          allowsText: true
        }
      ]
    }
  })
  expect(opened.out.some(item => item.type === 'send')).toBe(false)
  const before = structuredClone(opened.state.pending)
  const encoded = provider.agent.driver.encode(
    opened.state,
    {
      type: 'reply',
      request: question.request,
      reply: {
        answers: {
          '1': { options: ['yes'] },
          '2': { options: ['Mon', 'Wed'] }
        },
        text: 'not sent to Grok'
      }
    },
    question.request
  )
  expect(opened.state.pending).toEqual(before)
  // A decline is Grok's own outcome for an ask nobody answered.
  const declined = provider.agent.driver.encode(
    opened.state,
    {
      type: 'reply',
      request: question.request,
      reply: { declined: true }
    },
    question.request
  )
  if (!Array.isArray(declined) || !declined[0] || !('bytes' in declined[0]))
    throw new Error('the decline was not sent')
  expect(JSON.parse(Buffer.from(declined[0].bytes).toString())).toEqual({
    jsonrpc: '2.0',
    id: 3,
    result: { outcome: 'cancelled' }
  })
  if (!Array.isArray(encoded) || !encoded[0] || !('bytes' in encoded[0]))
    throw new Error('the answer was not sent')
  expect(encoded).toHaveLength(1)
  const reply = JSON.parse(Buffer.from(encoded[0].bytes).toString())
  expect(reply).toEqual({
    jsonrpc: '2.0',
    id: 3,
    result: {
      outcome: 'accepted',
      answers: { 'Which option?': ['yes'], 'Which days?': ['Mon', 'Wed'] }
    }
  })
  const closed = apply(opened.state, entry(8, 'out', reply))
  expect(closed.out).toContainEqual({
    type: 'request-closed',
    request: question.request,
    how: 'answered'
  })
  expect(closed.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'question.answered',
        questionId: question.request
      })
    })
  )
  expect(closed.state.pending).toEqual({})
})

test('a raw response is sent to Grok unchanged', () => {
  const opened = apply(
    started(),
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 8,
      method: '_x.ai/exit_plan_mode',
      params: {}
    })
  )
  const request = opened.out.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened' || request.what.kind !== 'approval')
    throw new Error('plan exit was not passed on')
  expect(request.what.subject).toMatchObject({
    subject: { kind: 'other', title: '_x.ai/exit_plan_mode' },
    choices: [
      { id: 'approve', effect: 'approve', scope: 'once' },
      { id: 'changes', effect: 'decline', scope: 'once', takesNote: true },
      { id: 'abandon', effect: 'cancel', scope: 'once' }
    ]
  })
  expect(opened.out.some(item => item.type === 'send')).toBe(false)
  const response = { outcome: 'cancelled', reason: 'not now' }
  const before = structuredClone(opened.state.pending)
  const encoded = provider.agent.driver.encode(
    opened.state,
    { type: 'answer', request: request.request, answer: { response } },
    request.request
  )
  expect(opened.state.pending).toEqual(before)
  if (!Array.isArray(encoded) || !encoded[0] || !('bytes' in encoded[0]))
    throw new Error('raw response was refused')
  const reply = JSON.parse(Buffer.from(encoded[0].bytes).toString())
  expect(reply).toEqual({ jsonrpc: '2.0', id: 8, result: response })
  const closed = apply(opened.state, entry(7, 'out', reply))
  expect(closed.out).toContainEqual({
    type: 'request-closed',
    request: request.request,
    how: 'answered'
  })
  expect(closed.state.pending).toEqual({})
})

const openFixed = (method: string, params: Record<string, unknown>) => {
  const opened = apply(
    started(),
    entry(6, 'in', { jsonrpc: '2.0', id: 8, method, params })
  )
  const request = opened.out.find(item => item.type === 'request-opened')
  if (request?.type !== 'request-opened' || request.what.kind !== 'approval')
    throw new Error(`${method} was not passed on as an approval`)
  return { opened, request, subject: request.what.subject }
}

const replyFor = (
  opened: ReturnType<typeof openFixed>['opened'],
  request: RequestId,
  answer: ApprovalAnswer
) => {
  const encoded = provider.agent.driver.encode(
    opened.state,
    { type: 'answer', request, answer },
    request
  )
  if (!Array.isArray(encoded) || !encoded[0] || !('bytes' in encoded[0]))
    return { refused: encoded }
  return JSON.parse(Buffer.from(encoded[0].bytes).toString())
}

test('plan exit: approve, request changes with a note, and abandon are each the reply Grok reads', () => {
  const { opened, request } = openFixed('_x.ai/exit_plan_mode', {
    sessionId: 'vendor-1',
    toolCallId: 'call-9',
    planContent: 'Create hello.txt.'
  })
  expect(replyFor(opened, request.request, 'approve')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'approved' }
  })
  expect(
    replyFor(opened, request.request, {
      choiceId: 'changes',
      note: 'Also write bye.txt.'
    })
  ).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'changes', feedback: 'Also write bye.txt.' }
  })
  expect(replyFor(opened, request.request, 'abandon')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'abandoned' }
  })
  expect(replyFor(opened, request.request, 'changes')).toHaveProperty('refused')
  expect(replyFor(opened, request.request, 'nope')).toHaveProperty('refused')
})

test('an MCP form: accept takes the form values, decline and cancel take none', () => {
  const requestedSchema = {
    type: 'object',
    properties: {
      color: { type: 'string', title: 'Color', enum: ['red', 'green'] }
    },
    required: ['color']
  }
  const { opened, request, subject } = openFixed('_x.ai/mcp/elicit', {
    sessionId: 'vendor-1',
    toolCallId: 'mcp-elicit-1',
    serverName: 'probe',
    message: 'Pick a color.',
    mode: 'form',
    requestedSchema
  })
  expect(subject).toMatchObject({
    choices: [
      {
        id: 'accept',
        effect: 'approve',
        scope: 'once',
        contentSchema: requestedSchema
      },
      { id: 'decline', effect: 'decline', scope: 'once' },
      { id: 'cancel', effect: 'cancel', scope: 'once' }
    ]
  })
  expect(
    replyFor(opened, request.request, {
      choiceId: 'accept',
      content: { color: 'red' }
    })
  ).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'accept', content: { color: 'red' } }
  })
  expect(replyFor(opened, request.request, 'decline')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'decline' }
  })
  expect(replyFor(opened, request.request, 'cancel')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'cancel' }
  })
})

test('an MCP URL request offers accept (no content), decline and cancel; each is the reply Grok reads', () => {
  const { opened, request, subject } = openFixed('_x.ai/mcp/elicit', {
    sessionId: 'vendor-1',
    toolCallId: 'mcp-elicit-3',
    serverName: 'probe',
    message: 'Open the consent page.',
    mode: 'url',
    url: 'https://example.test/consent',
    elicitationId: 'e-1'
  })
  expect(subject).toMatchObject({
    choices: [
      { id: 'accept', effect: 'approve', scope: 'once' },
      { id: 'decline', effect: 'decline', scope: 'once' },
      { id: 'cancel', effect: 'cancel', scope: 'once' }
    ]
  })
  expect((subject as { choices: object[] }).choices[0]).not.toHaveProperty(
    'contentSchema'
  )
  expect(replyFor(opened, request.request, 'accept')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'accept' }
  })
  expect(replyFor(opened, request.request, 'decline')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'decline' }
  })
  expect(replyFor(opened, request.request, 'cancel')).toEqual({
    jsonrpc: '2.0',
    id: 8,
    result: { outcome: 'cancel' }
  })
  const response = { action: 'accept' }
  expect(
    replyFor(opened, request.request, { response } as unknown as ApprovalAnswer)
  ).toEqual({ jsonrpc: '2.0', id: 8, result: response })
})

test('an MCP request in a mode other than form or URL keeps the options Grok gives it', () => {
  const { subject } = openFixed('_x.ai/mcp/elicit', {
    sessionId: 'vendor-1',
    toolCallId: 'mcp-elicit-4',
    serverName: 'probe',
    message: 'Something else.',
    mode: 'other',
    options: [{ optionId: 'open', name: 'Open', kind: 'allow_once' }]
  })
  expect(subject).toMatchObject({
    choices: [{ id: 'open', effect: 'approve', scope: 'once' }]
  })
})

test('an MCP request with no form fields offers accept without content', () => {
  const { subject } = openFixed('_x.ai/mcp/elicit', {
    sessionId: 'vendor-1',
    toolCallId: 'mcp-elicit-2',
    serverName: 'probe',
    message: 'Confirm.',
    mode: 'form',
    requestedSchema: { type: 'object', properties: {} }
  })
  const accept = (subject as { choices: Record<string, unknown>[] }).choices[0]
  expect(accept).toMatchObject({ id: 'accept', effect: 'approve' })
  expect(accept).not.toHaveProperty('contentSchema')
})

test('Grok: a question with no text keeps the others at their positions', () => {
  const opened = apply(
    started(),
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 4,
      method: '_x.ai/ask_user_question',
      params: {
        sessionId: 'vendor-1',
        questions: [{ question: '' }, { question: 'B?', options: ['x'] }]
      }
    })
  )
  const ask = opened.out.find(item => item.type === 'request-opened')
  if (ask?.type !== 'request-opened' || ask.what.kind !== 'question')
    throw new Error('no ask')
  expect(ask.what.question.questions.map(question => question.id)).toEqual([
    '2'
  ])
  const encoded = provider.agent.driver.encode(
    opened.state,
    {
      type: 'reply',
      request: ask.request,
      reply: { answers: { '2': { options: ['x'] } }, text: 'x' }
    },
    ask.request
  )
  if (!Array.isArray(encoded) || !encoded[0] || !('bytes' in encoded[0]))
    throw new Error('the answer was not sent')
  expect(JSON.parse(Buffer.from(encoded[0].bytes).toString())).toEqual({
    jsonrpc: '2.0',
    id: 4,
    result: { outcome: 'accepted', answers: { 'B?': ['x'] } }
  })
})

// The two requests as Grok 1.0.116 sent them for a file write and an MCP
// tool that a project's `permission.ask` rules put up for approval.
const writeRequest = {
  jsonrpc: '2.0',
  id: 0,
  method: 'session/request_permission',
  params: {
    sessionId: 'vendor-1',
    toolCall: {
      toolCallId: 'call-w',
      kind: 'edit',
      title: 'Write `/work/note.txt`',
      rawInput: { variant: 'Write', file_path: '/work/note.txt', content: 'hi' }
    },
    options: [
      {
        optionId: 'allow-edits-session',
        name: 'Yes, allow edits in work/ and memory for this session',
        kind: 'allow_always'
      },
      { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
      {
        optionId: 'reject-once',
        name: 'No, and tell Grok what to do differently',
        kind: 'reject_once'
      }
    ]
  }
}
const mcpRequest = {
  jsonrpc: '2.0',
  id: 1,
  method: 'session/request_permission',
  params: {
    sessionId: 'vendor-1',
    toolCall: {
      toolCallId: 'call-m',
      kind: 'other',
      title: 'cvlog__ping',
      rawInput: { variant: 'UseTool', tool_name: 'cvlog__ping', tool_input: {} }
    },
    options: [
      { optionId: 'always-allow', name: 'always allow', kind: 'allow_always' },
      { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' }
    ]
  }
}

test.each([
  ['a file write', writeRequest],
  ['an MCP tool', mcpRequest]
])('the one-time reject of %s takes a note', (_, request) => {
  const opened = apply(started(), entry(6, 'in', request))
  const ask = opened.out.find(item => item.type === 'request-opened')
  if (ask?.type !== 'request-opened' || ask.what.kind !== 'approval')
    throw new Error('approval was not opened')
  const { choices } = ask.what.subject as unknown as {
    choices: { id: string; takesNote?: true }[]
  }
  expect(choices.filter(choice => choice.takesNote === true)).toEqual([
    {
      id: 'reject-once',
      origin: 'request',
      effect: 'decline',
      takesNote: true,
      scope: 'once'
    }
  ])
  const noted = provider.agent.driver.encode(
    opened.state,
    {
      type: 'answer',
      request: ask.request,
      answer: { choiceId: 'reject-once', note: 'reply KIWI instead' }
    },
    'noted'
  )
  if (!Array.isArray(noted)) throw new Error('noted answer was refused')
  expect(JSON.parse(Buffer.from(noted[0]?.bytes ?? []).toString())).toEqual({
    jsonrpc: '2.0',
    id: request.id,
    result: {
      outcome: { outcome: 'selected', optionId: 'reject-once' },
      _meta: { followup_message: 'reply KIWI instead' }
    }
  })
})
