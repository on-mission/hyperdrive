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

// Shapes as Grok 1.0.116 sent them in a live `/loop` and a background
// command (ids shortened): a helper that ends after its parent's turn,
// Grok's wake-up for it, a helper Grok does not wake for, and a task wake.

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })
const parent = 'vendor-1'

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

type State = ReturnType<typeof provider.agent.fold.initial>['state']

const usage = (input: number, output: number, ticks: number) => ({
  inputTokens: input,
  outputTokens: output,
  totalTokens: input + output,
  cachedReadTokens: 0,
  cacheCreationTokens: 0,
  reasoningTokens: 0,
  modelCalls: 1,
  costUsdTicks: ticks
})

const notice = (
  session: string,
  update: Record<string, unknown>,
  promptId?: string
) => ({
  jsonrpc: '2.0',
  method: '_x.ai/session_notification',
  params: {
    sessionId: session,
    update,
    ...(promptId === undefined ? {} : { _meta: { promptId } })
  }
})

const sessionUpdate = (
  session: string,
  update: Record<string, unknown>,
  promptId?: string
) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: {
    sessionId: session,
    update,
    ...(promptId === undefined ? {} : { _meta: { promptId } })
  }
})

const queue = (running: string | null, runningText?: string) => ({
  jsonrpc: '2.0',
  method: '_x.ai/queue/changed',
  params: {
    sessionId: parent,
    entries: [],
    ...(running === null
      ? {}
      : { runningPromptId: running, runningText, runningKind: 'prompt' })
  }
})

const echo = (index: number, words: string, synthetic: boolean) =>
  sessionUpdate(parent, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: words },
    _meta: {
      modelId: 'grok-4.5',
      promptIndex: index,
      ...(synthetic ? { hideFromScrollback: true, syntheticPrompt: true } : {})
    }
  })

const say = (words: string, promptId: string, session = parent) =>
  sessionUpdate(
    session,
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: words }
    },
    promptId
  )

const ended = (
  promptId: string,
  used: ReturnType<typeof usage>,
  session = parent
) =>
  notice(session, {
    sessionUpdate: 'turn_completed',
    prompt_id: promptId,
    stop_reason: 'end_turn',
    usage: used
  })

// The queue and the echo word a helper's wake-up differently (seen live).
const wakeQueued = (child: string) =>
  `<system-reminder>\nBackground subagent "${child}" (general-purpose: "loop: Reply with the single word TICK. (every 1 minute)") completed successfully.\n</system-reminder>`
const wakeText = (child: string) =>
  `<system-reminder>\nWhile you were idle, 1 background subagent completed:\n- [general-purpose] "loop: Reply with the single word TICK. (every 1 minute)" — completed successfully\n=== Task ${child} ===\n</system-reminder>`

const run = () => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  let state: State = started.state
  const outs: FoldOutput<Body>[] = []
  let seq = 0
  const feed = (dir: 'in' | 'out', value: unknown) => {
    seq += 1
    const next = provider.agent.fold.apply(state, entry(seq, dir, value), {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq,
        byteOffset
      })
    })
    state = next.state
    outs.push(...next.out)
  }
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  feed('out', JSON.parse(Buffer.from(initialize.bytes).toString()))
  feed('in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  feed('out', {
    jsonrpc: '2.0',
    id: 'session',
    method: 'session/new',
    params: {}
  })
  feed('in', { jsonrpc: '2.0', id: 'session', result: { sessionId: parent } })
  return { feed, outs: () => outs, state: () => state }
}

const events = (outs: readonly FoldOutput<Body>[]) =>
  outs.flatMap(item =>
    item.type === 'event' || item.type === 'final'
      ? [item.event as Record<string, unknown>]
      : []
  )

test('Grok-started prompts are vendor turns with their prompt, text and own usage', () => {
  const grok = run()
  // Hyper's prompt: the model schedules a loop, whose first fire is helper A.
  grok.feed('out', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    method: 'session/prompt',
    params: {
      sessionId: parent,
      prompt: [{ type: 'text', text: '/loop 1m TICK' }]
    }
  })
  grok.feed('in', queue('p-1', '/loop 1m TICK'))
  grok.feed('in', echo(0, '/loop 1m TICK', false))
  grok.feed('in', say('Scheduled.', 'p-1'))
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'child-a',
      child_session_id: 'child-a',
      parent_session_id: parent,
      parent_prompt_id: 'p-1',
      description: 'loop: Reply with the single word TICK. (every 1 minute)'
    })
  )
  grok.feed('in', ended('p-1', usage(48000, 500, 1_000_000)))
  grok.feed('in', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    result: { stopReason: 'end_turn' }
  })
  grok.feed('in', queue(null))
  // Helper A ends after the parent's turn; Grok wakes the parent for it.
  grok.feed('in', say('TICK', 'child-run-a', 'child-a'))
  grok.feed('in', ended('child-run-a', usage(23000, 80, 300_000), 'child-a'))
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'subagent_finished',
      subagent_id: 'child-a',
      child_session_id: 'child-a',
      status: 'completed',
      output: 'TICK',
      will_wake: true
    })
  )
  // Helper D ends too; its child total came before the wake starts.
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'child-d',
      child_session_id: 'child-d',
      parent_session_id: parent,
      parent_prompt_id: 'p-1',
      description: 'second helper'
    })
  )
  grok.feed('in', ended('child-run-d', usage(21000, 36, 100_000), 'child-d'))
  grok.feed('in', queue('subagent-completed-child-a', wakeQueued('child-a')))
  // Grok's own updates before the echo do not stand in for the prompt.
  grok.feed(
    'in',
    sessionUpdate(parent, {
      sessionUpdate: 'available_commands_update',
      availableCommands: []
    })
  )
  grok.feed('in', echo(1, wakeText('child-a'), true))
  // D's end arrives while A's wake runs: no wake of its own comes for it.
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'subagent_finished',
      subagent_id: 'child-d',
      child_session_id: 'child-d',
      status: 'completed',
      output: 'BETA',
      will_wake: true
    })
  )
  grok.feed('in', say('TICK', 'subagent-completed-child-a'))
  grok.feed(
    'in',
    ended('subagent-completed-child-a', usage(25000, 30, 200_000))
  )
  grok.feed('in', queue(null))
  // Helper B (a later fire) ends, and Grok does not wake for it.
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'child-b',
      child_session_id: 'child-b',
      parent_session_id: parent,
      description: 'loop: Reply with the single word TICK. (every 1 minute)'
    })
  )
  grok.feed('in', ended('child-run-b', usage(11000, 40, 100_000), 'child-b'))
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'subagent_finished',
      subagent_id: 'child-b',
      child_session_id: 'child-b',
      status: 'completed',
      output: 'TICK',
      will_wake: false
    })
  )
  // A monitor line: Grok sends no echo, so the queue's text stands in.
  const lineText =
    '<monitor-event task_id="m-1">\n[probe ticks] tick-1\n</monitor-event>'
  grok.feed('in', queue('notifications-n-1', lineText))
  grok.feed(
    'in',
    notice(parent, {
      sessionUpdate: 'hook_run_started',
      prompt_id: 'notifications-n-1'
    })
  )
  grok.feed('in', say('tick', 'notifications-n-1'))
  grok.feed('in', ended('notifications-n-1', usage(24100, 5, 80_000)))
  grok.feed('in', queue(null))
  // A background command ends and Grok wakes the parent.
  const taskText =
    '<system-reminder>\nBackground task "t-1" completed (exit code: 0).\n</system-reminder>'
  grok.feed('in', queue('task-completed-t-1', `${taskText} (queued wording)`))
  grok.feed(
    'in',
    sessionUpdate(parent, { sessionUpdate: 'session_info_update', title: 'x' })
  )
  grok.feed('in', echo(2, taskText, true))
  grok.feed('in', say('DONE', 'task-completed-t-1'))
  grok.feed('in', ended('task-completed-t-1', usage(24000, 10, 90_000)))
  grok.feed('in', queue(null))

  const all = events(grok.outs())
  const turnsStarted = all.filter(item => item['type'] === 'turn.started')
  expect(turnsStarted.map(item => [item['turnId'], item['startedBy']])).toEqual(
    [
      ['c1', undefined],
      [
        'subagent-completed-child-a',
        { kind: 'vendor', cause: { what: 'helper-done', workId: 'child-a' } }
      ],
      ['helper-usage-child-b', { kind: 'vendor' }],
      [
        'notifications-n-1',
        { kind: 'vendor', cause: { what: 'monitor', workId: 'm-1' } }
      ],
      [
        'task-completed-t-1',
        { kind: 'vendor', cause: { what: 'task-done', workId: 't-1' } }
      ]
    ]
  )
  const completed = all
    .filter(item => item['type'] === 'turn.completed')
    .map(item => item['turnId'])
  expect(completed).toEqual([
    'c1',
    'subagent-completed-child-a',
    'helper-usage-child-b',
    'notifications-n-1',
    'task-completed-t-1'
  ])

  // Grok's own prompts are the vendor turns' user messages, word for word.
  expect(
    all
      .filter(item => item['type'] === 'message.user')
      .map(item => [item['turnId'], item['text'], item['sentBy']])
  ).toEqual([
    [
      'subagent-completed-child-a',
      wakeText('child-a'),
      { kind: 'vendor', clientId: 'subagent-completed-child-a' }
    ],
    [
      'notifications-n-1',
      lineText,
      { kind: 'vendor', clientId: 'notifications-n-1' }
    ],
    [
      'task-completed-t-1',
      taskText,
      { kind: 'vendor', clientId: 'task-completed-t-1' }
    ]
  ])
  // The wake's reply is that turn's text, not a notice on the old turn.
  expect(
    all
      .filter(
        item =>
          item['type'] === 'text.completed' && item['helperId'] === undefined
      )
      .map(item => [item['turnId'], item['text']])
  ).toEqual([
    ['c1', 'Scheduled.'],
    ['subagent-completed-child-a', 'TICK'],
    ['notifications-n-1', 'tick'],
    ['task-completed-t-1', 'DONE']
  ])
  expect(all.filter(item => item['type'] === 'notice')).toEqual([])

  // One usage per turn. The parent's is Grok's own total, never replaced.
  const usageOf = (turnId: string) =>
    all
      .filter(item => item['type'] === 'usage' && item['turnId'] === turnId)
      .map(item => (item['tokens'] as { total: number }).total)
  expect(usageOf('c1')).toEqual([48500])
  // The wake turn carries its own run plus the helper that caused it.
  // It carries its own run plus every helper it covered: A, and D, which
  // ended while it ran.
  expect(usageOf('subagent-completed-child-a')).toEqual([25030 + 23080 + 21036])
  expect(usageOf('helper-usage-child-b')).toEqual([11040])
  expect(usageOf('task-completed-t-1')).toEqual([24010])
  expect(
    all.filter(
      item => item['type'] === 'usage' && item['helperId'] !== undefined
    )
  ).toEqual([])
})
