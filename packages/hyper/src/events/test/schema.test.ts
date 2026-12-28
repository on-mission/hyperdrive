import { expect, test } from 'vitest'
import { planKinds } from '../plan-id.js'
import {
  approvalRequestedSchema,
  logEntrySchema,
  sessionEventSchema,
  type TurnContentType,
  turnContentTypes,
  writeEventSchema
} from '../schema.js'

const oldText = {
  formatVersion: 1,
  id: 'e-1',
  sessionId: 'session-1',
  at: 1,
  type: 'text.delta',
  text: 'hello'
}
const oldPlan = {
  ...oldText,
  type: 'plan',
  state: 'cleared',
  planId: 'foreign'
}

test('old log entries without turn, item or plan role still read', () => {
  expect(sessionEventSchema.safeParse(oldText).success).toBe(true)
  expect(sessionEventSchema.safeParse(oldPlan).success).toBe(true)
  expect(logEntrySchema.safeParse(oldPlan).success).toBe(true)
  expect(
    logEntrySchema.safeParse({
      ...oldText,
      type: 'tool.started',
      toolCallId: 'tool-1',
      name: 'Bash',
      kind: 'command',
      input: 'pwd'
    }).success
  ).toBe(true)
})

const resolution = {
  formatVersion: 1,
  id: 'e-1',
  sessionId: 'session-1',
  at: 1,
  type: 'approval.resolved',
  approvalId: 'ap-1'
}

const stamp = { formatVersion: 1, id: 'e-1', sessionId: 'session-1', at: 1 }
const tokens = {
  input: 1,
  cachedRead: 0,
  cacheCreation: 0,
  output: 1,
  reasoning: 0,
  total: 2
}

// One complete new event of each turn content type, without its turnId.
const turnContent = {
  'text.delta': { type: 'text.delta', itemId: 'item-1', text: 'a' },
  'text.completed': { type: 'text.completed', itemId: 'item-1', text: 'a' },
  'reasoning.delta': { type: 'reasoning.delta', itemId: 'item-1', text: 'a' },
  'reasoning.completed': {
    type: 'reasoning.completed',
    itemId: 'item-1',
    text: 'a'
  },
  'tool.started': {
    type: 'tool.started',
    toolCallId: 'tool-1',
    name: 'Bash',
    kind: 'command',
    input: 'pwd'
  },
  'tool.output': { type: 'tool.output', toolCallId: 'tool-1', text: 'a' },
  'tool.completed': {
    type: 'tool.completed',
    toolCallId: 'tool-1',
    output: 'a',
    status: 'stopped'
  },
  plan: {
    type: 'plan',
    planId: 'plan-1',
    role: planKinds[0],
    state: 'cleared'
  },
  question: {
    type: 'question',
    questionId: 'q-1',
    questions: [
      {
        id: '1',
        text: 'Which?',
        options: [],
        multiSelect: false,
        allowsText: true
      }
    ],
    request: null
  },
  'question.answered': {
    type: 'question.answered',
    questionId: 'q-1',
    answers: { '1': { text: 'A' } },
    text: 'A'
  },
  'approval.requested': {
    type: 'approval.requested',
    approvalId: 'ap-1',
    subject: { kind: 'command', command: 'pwd' },
    choices: [
      { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' },
      { id: 'cancel', origin: 'hyper', effect: 'cancel', scope: 'once' }
    ]
  },
  'approval.resolved': {
    type: 'approval.resolved',
    approvalId: 'ap-1',
    outcome: 'disconnected'
  },
  usage: {
    type: 'usage',
    model: 'gpt-5.4',
    tokens,
    cost: null,
    context: { used: null, limit: null }
  },
  'turn.diff': { type: 'turn.diff', diff: 'diff --git a/a b/a\n' }
} satisfies Record<TurnContentType, object>

test.each(
  turnContentTypes
)('a new %s is written with its event turn placement', type => {
  const event = { ...stamp, ...turnContent[type] }
  expect(writeEventSchema.safeParse(event).success).toBe(
    type === 'question.answered' ||
      type === 'approval.requested' ||
      type === 'approval.resolved'
  )
  expect(
    writeEventSchema.safeParse({ ...event, turnId: 'turn-1' }).success
  ).toBe(true)
})

test('a failed turn from an older log still reads without a failure', () => {
  const old = {
    formatVersion: 1,
    id: 'old-1',
    sessionId: 'session-1',
    at: 1,
    type: 'turn.completed',
    outcome: 'failed',
    error: 'old failure'
  }
  const parsed = logEntrySchema.safeParse(old)
  expect(parsed.success).toBe(true)
  if (parsed.success) expect('failure' in parsed.data).toBe(false)
  expect(sessionEventSchema.safeParse(old).success).toBe(false)
})

test.each([
  {
    kind: 'invalid-request',
    message: 'conflict',
    refusal: 'command-id-conflict'
  },
  { kind: 'other', message: 'uncertain', delivery: 'unknown' },
  {
    kind: 'version-too-old',
    message: 'update',
    provider: 'claude',
    raw: { code: 'claude_code_version_too_old' }
  }
])('saved failed commands retain new fields %#', failure => {
  const event = {
    formatVersion: 1,
    id: 'entry',
    sessionId: 'session',
    at: 1,
    type: 'command',
    state: 'settled',
    command: 'send',
    commandId: 'cmd',
    outcome: 'failed',
    failure
  }
  expect(logEntrySchema.parse(JSON.parse(JSON.stringify(event)))).toMatchObject(
    { failure }
  )
})

test.each([
  {
    kind: 'invalid-request',
    message: 'conflict',
    refusal: 'command-id-conflict'
  },
  { kind: 'other', message: 'uncertain', delivery: 'unknown' },
  {
    kind: 'version-too-old',
    message: 'update',
    provider: 'claude',
    raw: { code: 'claude_code_version_too_old' }
  }
])('saved error and turn events retain the new failure fields %#', failure => {
  const envelope = {
    formatVersion: 1,
    id: 'entry',
    sessionId: 'session',
    at: 1
  }
  for (const event of [
    {
      ...envelope,
      type: 'error',
      message: failure.message,
      retrying: false,
      failure
    },
    {
      ...envelope,
      type: 'turn.completed',
      turnId: 'turn',
      outcome: 'failed',
      error: failure.message,
      failure
    }
  ])
    expect(
      logEntrySchema.parse(JSON.parse(JSON.stringify(event)))
    ).toMatchObject({ failure })
})

test('future saved failure kinds and refusals remain readable', () => {
  const failure = {
    kind: 'future-kind',
    message: 'vendor words',
    refusal: 'future-refusal'
  }
  const envelope = {
    formatVersion: 1,
    id: 'entry',
    sessionId: 'session',
    at: 1
  }
  for (const event of [
    {
      ...envelope,
      type: 'error',
      message: 'vendor words',
      retrying: false,
      failure
    },
    {
      ...envelope,
      type: 'turn.completed',
      turnId: 'turn',
      outcome: 'failed',
      error: 'vendor words',
      failure
    },
    {
      ...envelope,
      type: 'command',
      state: 'settled',
      command: 'send',
      commandId: 'cmd',
      outcome: 'failed',
      failure
    }
  ]) {
    expect(logEntrySchema.parse(event)).toMatchObject({
      failure: { kind: 'other', message: 'vendor words' }
    })
    expect(
      Reflect.get(
        Reflect.get(logEntrySchema.parse(event), 'failure'),
        'refusal'
      )
    ).toBeUndefined()
  }
})

const base = { formatVersion: 1, sessionId: 'session-1', at: 1 }

test('new records carry metadata, a non-user kind and queue as given', () => {
  const metadata = { a: [1, { b: null }], c: 'd' }
  const queued = logEntrySchema.parse({
    ...base,
    id: 'q',
    type: 'message.queued',
    messageId: 'm',
    text: 'status',
    metadata,
    kind: 'system'
  })
  expect(queued).toMatchObject({ metadata, kind: 'system' })
  expect(
    logEntrySchema.safeParse({
      ...base,
      id: 'q2',
      type: 'message.queued',
      messageId: 'm',
      text: 'x',
      kind: 'user'
    }).success
  ).toBe(false)
  const intent = logEntrySchema.parse({
    ...base,
    id: 'i',
    type: 'command',
    command: 'send',
    state: 'intent',
    commandId: 'c',
    text: 'status',
    metadata,
    queue: true
  })
  expect(intent).toMatchObject({ metadata, queue: true })
})

test('a stray takesNote on an approve choice is dropped, not refused', () => {
  const parsed = approvalRequestedSchema.parse({
    formatVersion: 1,
    id: 'event',
    sessionId: 'session',
    at: 1,
    type: 'approval.requested',
    approvalId: 'ap-1',
    subject: { kind: 'command', command: 'pwd' },
    choices: [
      {
        id: 'allow',
        origin: 'request',
        effect: 'approve',
        scope: 'once',
        takesNote: true
      },
      {
        id: 'deny',
        origin: 'request',
        effect: 'decline',
        scope: 'once',
        takesNote: true
      }
    ]
  })
  expect(parsed.choices).toEqual([
    { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' },
    {
      id: 'deny',
      origin: 'request',
      effect: 'decline',
      scope: 'once',
      takesNote: true
    }
  ])
})
