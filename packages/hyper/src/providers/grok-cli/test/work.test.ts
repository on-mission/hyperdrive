import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldOutput, WorkRequest } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

// Frames as Grok 1.0.116 sent them in live runs (`/loop 1m`, a background
// command, a monitor, a background helper; ids shortened).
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

const start = (mode: 'new' | 'resume' = 'new', body?: Body) => {
  const started = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode,
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    ...(mode === 'resume'
      ? { resume: { vendorSessionId: parent }, body: body ?? null }
      : {})
  } as never)
  let state: State = started.state
  const outs: FoldOutput<Body>[] = []
  let seq = 0
  const feed = (dir: 'in' | 'out', value: unknown) => {
    seq += 1
    const at = seq
    const next = provider.agent.fold.apply(state, entry(at, dir, value), {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq: at,
        byteOffset
      })
    })
    state = next.state
    outs.push(...next.out)
  }
  const initialize = started.out.find(item => item.type === 'send')
  if (initialize?.type === 'send')
    feed('out', JSON.parse(Buffer.from(initialize.bytes).toString()))
  feed('in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  feed('out', {
    jsonrpc: '2.0',
    id: 'session',
    method: mode === 'resume' ? 'session/resume' : 'session/new',
    params: {}
  })
  feed('in', { jsonrpc: '2.0', id: 'session', result: { sessionId: parent } })
  const events = () =>
    outs.flatMap(item =>
      item.type === 'event' || item.type === 'final'
        ? [item.event as Record<string, unknown>]
        : []
    )
  const work = () =>
    events().filter(
      item => item['type'] === 'work.changed' || item['type'] === 'work.ended'
    )
  const ask = (request: WorkRequest, commandId = 'work/abc') => {
    const encoded = provider.agent.driver.encode(
      state,
      { type: 'work', request },
      commandId
    )
    if (!Array.isArray(encoded)) return encoded
    const frame = JSON.parse(Buffer.from(encoded[0]?.bytes ?? []).toString())
    feed('out', frame)
    return frame as {
      id: string
      method: string
      params: Record<string, unknown>
    }
  }
  const answer = (id: string, result: unknown) => {
    const before = outs.length
    feed('in', { jsonrpc: '2.0', id, result })
    return outs.slice(before).find(item => item.type === 'work-result')
  }
  const exit = (code: number | null, signal: string | null) => {
    seq += 1
    const at = seq
    const next = provider.agent.fold.apply(
      state,
      {
        kind: 'exit',
        code,
        signal,
        stamp: { seq: at, wallMs: at, monoMs: at, formatVersion: 1 }
      } as RecordEntry,
      {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection,
          dir: 'in',
          seq: at,
          byteOffset
        })
      }
    )
    state = next.state
    outs.push(...next.out)
  }
  return { feed, events, work, ask, answer, exit, state: () => state, outs }
}

const note = (
  update: Record<string, unknown>,
  meta?: Record<string, unknown>
) => ({
  jsonrpc: '2.0',
  method: '_x.ai/session_notification',
  params: {
    sessionId: parent,
    update,
    ...(meta === undefined ? {} : { _meta: meta })
  }
})
const method = (
  name: string,
  update: Record<string, unknown>,
  meta?: Record<string, unknown>
) => ({
  jsonrpc: '2.0',
  method: name,
  params: {
    sessionId: parent,
    update,
    ...(meta === undefined ? {} : { _meta: meta })
  }
})
const prompt = (grok: ReturnType<typeof start>, id: string) => {
  grok.feed('out', {
    jsonrpc: '2.0',
    id: `command/${id}/0`,
    method: 'session/prompt',
    params: { sessionId: parent, prompt: [] }
  })
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: { sessionId: parent, entries: [], runningPromptId: `p-${id}` }
  })
}
const endPrompt = (grok: ReturnType<typeof start>, id: string) => {
  grok.feed('in', {
    jsonrpc: '2.0',
    id: `command/${id}/0`,
    result: { stopReason: 'end_turn' }
  })
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: { sessionId: parent, entries: [] }
  })
}
const toolCall = (
  name: string,
  toolCallId: string,
  rawInput: Record<string, unknown>
) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: {
    sessionId: parent,
    _meta: { promptId: 'p-c1' },
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: name,
      rawInput,
      _meta: { 'x.ai/tool': { name, kind: name } }
    }
  }
})

test('a /loop is a schedule; its fire is a helper task, and the wake names the schedule', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    toolCall('scheduler_create', 'call-s', {
      interval: '1m',
      prompt: 'Reply TICK.',
      fire_immediately: true
    })
  )
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-1',
      prompt: 'Reply TICK.',
      human_schedule: 'every 1 minute',
      next_fire_at: '2026-12-26T21:00:12.168267+00:00'
    })
  )
  grok.feed(
    'in',
    method(
      '_x.ai/scheduled_task_fired',
      {
        sessionUpdate: 'scheduled_task_fired',
        task_id: 'sched-1',
        prompt: 'Reply TICK.',
        human_schedule: 'every 1 minute',
        next_fire_at: '2026-12-26T21:01:12.168764+00:00',
        subagent_id: 'fire-1'
      },
      { agentTimestampMs: 1798318812169 }
    )
  )
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'fire-1',
      child_session_id: 'fire-1',
      parent_session_id: parent,
      description: 'loop: Reply TICK. (every 1 minute)'
    })
  )
  endPrompt(grok, 'c1')
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_finished',
      subagent_id: 'fire-1',
      child_session_id: 'fire-1',
      status: 'completed',
      output: 'TICK',
      will_wake: true
    })
  )
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: parent,
      entries: [],
      runningPromptId: 'subagent-completed-fire-1'
    }
  })
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_deleted', {
      sessionUpdate: 'scheduled_task_deleted',
      task_id: 'sched-1',
      reason: 'deleted'
    })
  )

  const work = grok.work()
  expect(work[0]).toMatchObject({
    type: 'work.changed',
    work: {
      kind: 'schedule',
      workId: 'sched-1',
      state: 'pending',
      prompt: 'Reply TICK.',
      title: 'every 1 minute',
      when: { kind: 'every', intervalMs: 60_000 },
      nextAt: Date.parse('2026-12-26T21:00:12.168267+00:00'),
      createdInTurn: 'c1',
      toolCallId: 'call-s'
    }
  })
  expect(work[1]).toMatchObject({
    type: 'work.changed',
    work: {
      workId: 'sched-1',
      runs: 1,
      lastAt: 1798318812169,
      nextAt: Date.parse('2026-12-26T21:01:12.168764+00:00')
    }
  })
  expect(work[2]).toMatchObject({
    type: 'work.changed',
    work: {
      kind: 'task',
      workId: 'fire-1',
      what: 'agent',
      helperId: 'fire-1',
      state: 'running'
    }
  })
  expect(work[3]).toMatchObject({
    type: 'work.ended',
    workId: 'fire-1',
    state: 'done'
  })
  expect(work[4]).toMatchObject({
    type: 'work.ended',
    workId: 'sched-1',
    state: 'cancelled'
  })
  const wake = grok
    .events()
    .find(
      item =>
        item['type'] === 'turn.started' &&
        item['turnId'] === 'subagent-completed-fire-1'
    )
  expect(wake?.['startedBy']).toEqual({
    kind: 'vendor',
    cause: { what: 'schedule', workId: 'sched-1' }
  })
})

test('a schedule Grok arms again without its call has no timing, only its own words', () => {
  const grok = start()
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-9',
      prompt: 'Reply TICK.',
      human_schedule: 'every 2 minutes',
      next_fire_at: '2026-12-26T21:08:11.346025+00:00'
    })
  )
  const changed = grok.work()[0]
  expect(changed).toMatchObject({
    work: { kind: 'schedule', workId: 'sched-9', title: 'every 2 minutes' }
  })
  expect((changed?.['work'] as Record<string, unknown>)['when']).toBeUndefined()
})

test('background commands and monitors are tasks, with their ends and wake causes', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    method('_x.ai/task_backgrounded', {
      sessionUpdate: 'task_backgrounded',
      tool_call_id: 'call-b',
      task_id: 'bg-1',
      command: 'sleep 8 && echo BG_DONE',
      output_file: '/work/.grok/terminal/call-b.log',
      description: 'Background sleep',
      background_reason: 'requested'
    })
  )
  grok.feed(
    'in',
    method('_x.ai/task_backgrounded', {
      sessionUpdate: 'task_backgrounded',
      tool_call_id: 'call-m',
      task_id: 'mon-1',
      command: 'for i in 1 2; do sleep 4; echo tick-$i; done',
      monitor_description: 'probe ticks',
      description: 'probe ticks'
    })
  )
  endPrompt(grok, 'c1')
  grok.feed(
    'in',
    method('_x.ai/monitor_event', {
      sessionUpdate: 'monitor_event',
      task_id: 'mon-1',
      description: 'probe ticks',
      event_text: 'tick-1'
    })
  )
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: parent,
      entries: [],
      runningPromptId: 'notifications-n1',
      runningText:
        '<monitor-event task_id="mon-1">\n[probe ticks] tick-1\n</monitor-event>'
    }
  })
  grok.feed(
    'in',
    note({
      sessionUpdate: 'turn_completed',
      prompt_id: 'notifications-n1',
      stop_reason: 'end_turn'
    })
  )
  grok.feed(
    'in',
    method('_x.ai/task_completed', {
      sessionUpdate: 'task_completed',
      will_wake: true,
      task_snapshot: {
        task_id: 'bg-1',
        command: 'sleep 8 && echo BG_DONE',
        exit_code: 0,
        signal: null,
        explicitly_killed: false,
        kind: 'bash',
        output: 'BG_DONE\n'
      }
    })
  )
  grok.feed(
    'in',
    method('_x.ai/task_completed', {
      sessionUpdate: 'task_completed',
      will_wake: true,
      task_snapshot: {
        task_id: 'mon-1',
        exit_code: null,
        signal: 'killed',
        explicitly_killed: true,
        kind: 'monitor',
        output: 'tick-1\n'
      }
    })
  )
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: parent,
      entries: [],
      runningPromptId: 'task-completed-bg-1'
    }
  })

  const work = grok.work()
  expect(work[0]).toMatchObject({
    work: {
      kind: 'task',
      workId: 'bg-1',
      what: 'command',
      state: 'running',
      command: 'sleep 8 && echo BG_DONE',
      outputPath: '/work/.grok/terminal/call-b.log',
      toolCallId: 'call-b'
    }
  })
  expect(work[1]).toMatchObject({
    work: {
      kind: 'task',
      workId: 'mon-1',
      what: 'monitor',
      title: 'probe ticks'
    }
  })
  expect(
    work
      .filter(item => item['type'] === 'work.ended')
      .map(item => [item['workId'], item['state']])
  ).toEqual([
    ['bg-1', 'done'],
    ['mon-1', 'cancelled']
  ])
  expect(
    work.find(
      item =>
        item['type'] === 'work.changed' &&
        (item['work'] as Record<string, unknown>)['workId'] === 'bg-1' &&
        (item['work'] as Record<string, unknown>)['state'] === 'done'
    )
  ).toMatchObject({ work: { exitCode: 0 } })
  const started = grok.events().filter(item => item['type'] === 'turn.started')
  expect(
    started.find(item => item['turnId'] === 'notifications-n1')?.['startedBy']
  ).toEqual({ kind: 'vendor', cause: { what: 'monitor', workId: 'mon-1' } })
  expect(
    started.find(item => item['turnId'] === 'task-completed-bg-1')?.[
      'startedBy'
    ]
  ).toEqual({ kind: 'vendor', cause: { what: 'task-done', workId: 'bg-1' } })
})

test('a helper the model waits for in the foreground is no task', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    toolCall('spawn_subagent', 'call-h', {
      prompt: 'x',
      description: 'x',
      background: false
    })
  )
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'h-1',
      child_session_id: 'h-1',
      parent_session_id: parent,
      parent_prompt_id: 'p-c1',
      description: 'foreground'
    })
  )
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_finished',
      subagent_id: 'h-1',
      child_session_id: 'h-1',
      status: 'completed',
      output: 'ok'
    })
  )
  expect(grok.work()).toEqual([])
})

test('the controls are Grok’s own calls, and the answers are read back', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-1',
      prompt: 'p',
      human_schedule: 'every 1 minute'
    })
  )
  grok.feed(
    'in',
    toolCall('spawn_subagent', 'call-h', { prompt: 'x', description: 'x' })
  )
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'h-2',
      child_session_id: 'h-2',
      parent_session_id: parent,
      parent_prompt_id: 'p-c1',
      description: 'Sleep then reply'
    })
  )

  const list = grok.ask({ op: 'list' }, 'work/l1')
  expect(list).toMatchObject({
    method: '_x.ai/task/list',
    params: { sessionId: parent }
  })
  const listed = grok.answer('work/l1#list#', {
    result: {
      tasks: [
        {
          task_id: 'bg-1',
          command: 'sleep 40',
          kind: 'bash',
          is_backgrounded: true,
          completed: false,
          owner_session_id: parent,
          output: '',
          description: 'bg'
        },
        {
          task_id: 'mon-1',
          command: 'tail',
          kind: 'monitor',
          is_backgrounded: true,
          completed: false,
          owner_session_id: parent,
          output: 'beat-1\n'
        },
        {
          task_id: 'fg-1',
          command: 'sleep 5',
          kind: 'bash',
          is_backgrounded: false,
          completed: false,
          owner_session_id: parent
        },
        {
          task_id: 'done-1',
          command: 'true',
          kind: 'bash',
          is_backgrounded: true,
          completed: true,
          owner_session_id: parent
        },
        {
          task_id: 'child-1',
          command: 'sleep 40',
          kind: 'bash',
          is_backgrounded: true,
          completed: false,
          owner_session_id: 'h-2'
        }
      ]
    }
  })
  if (
    listed?.type !== 'work-result' ||
    !('op' in listed.result) ||
    listed.result.op !== 'list'
  )
    throw new Error('no list')
  expect(
    listed.result.work.map(item => [
      item.workId,
      item.kind === 'task' ? item.what : item.kind
    ])
  ).toEqual([
    ['bg-1', 'command'],
    ['mon-1', 'monitor'],
    ['h-2', 'agent']
  ])

  expect(
    grok.ask({ op: 'cancel', workId: 'sched-1' }, 'work/c1')
  ).toMatchObject({
    method: '_x.ai/scheduler/delete',
    params: { sessionId: parent, taskId: 'sched-1' }
  })
  expect(
    grok.answer('work/c1#cancel#sched-1', {
      result: { taskId: 'sched-1', deleted: true }
    })
  ).toMatchObject({
    result: { op: 'cancel', raw: { result: { deleted: true } } }
  })
  expect(grok.ask({ op: 'cancel', workId: 'h-2' }, 'work/c2')).toMatchObject({
    method: '_x.ai/subagent/cancel',
    params: { sessionId: parent, subagentId: 'h-2' }
  })
  expect(grok.ask({ op: 'cancel', workId: 'bg-1' }, 'work/c3')).toMatchObject({
    method: '_x.ai/task/kill',
    params: { sessionId: parent, taskId: 'bg-1' }
  })

  expect(
    grok.ask({ op: 'read-output', workId: 'mon-1' }, 'work/r1')
  ).toMatchObject({ method: '_x.ai/task/list' })
  const read = grok.answer('work/r1#read-output#mon-1', {
    result: {
      tasks: [
        {
          task_id: 'mon-1',
          output: 'beat-1\n',
          output_total_bytes: 7,
          truncated: false
        }
      ]
    }
  })
  expect(read).toMatchObject({
    result: {
      op: 'read-output',
      output: { output: 'beat-1\n', totalBytes: 7, truncated: false }
    }
  })

  expect(grok.ask({ op: 'cancel-all' })).toMatchObject({
    refused: { kind: 'unsupported-by-provider', capability: 'work' }
  })
  expect(grok.ask({ op: 'reorder', workIds: ['a'] })).toMatchObject({
    refused: { kind: 'unsupported-by-provider' }
  })
})

test('schedules and fires are saved with the turn and come back on a restart; helpers do not', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    toolCall('scheduler_create', 'call-s', { interval: '2m', prompt: 'p' })
  )
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-1',
      prompt: 'p',
      human_schedule: 'every 2 minutes'
    })
  )
  grok.feed(
    'in',
    toolCall('spawn_subagent', 'call-h', { prompt: 'x', description: 'x' })
  )
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'h-3',
      child_session_id: 'h-3',
      parent_session_id: parent,
      parent_prompt_id: 'p-c1',
      description: 'bg'
    })
  )
  const before = grok.outs.length
  endPrompt(grok, 'c1')
  const end = grok.outs
    .slice(before)
    .find(item => item.type === 'turn-ended' && item.settled === true)
  if (end?.type !== 'turn-ended' || end.settled !== true)
    throw new Error('no settle')
  expect(end.body.work).toMatchObject({
    schedules: {
      'sched-1': {
        intervalMs: 120_000,
        runs: 0,
        createdInTurn: 'c1',
        toolCallId: 'call-s'
      }
    },
    helperTasks: { 'h-3': { title: 'bg' } }
  })
  // Grok arms the schedule again in the new process, without the call.
  const resumed = start('resume', end.body)
  resumed.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-1',
      prompt: 'p',
      human_schedule: 'every 2 minutes'
    })
  )
  expect(resumed.work()[0]).toMatchObject({
    work: {
      workId: 'sched-1',
      when: { kind: 'every', intervalMs: 120_000 },
      toolCallId: 'call-s'
    }
  })
  expect(resumed.state().work.helperTasks).toEqual({})
})

test('a monitor wake without its line names no monitor', () => {
  const grok = start()
  grok.feed('in', {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: {
      sessionId: parent,
      entries: [],
      runningPromptId: 'notifications-n2'
    }
  })
  grok.feed(
    'in',
    note({
      sessionUpdate: 'agent_message_chunk',
      prompt_id: 'notifications-n2',
      content: { type: 'text', text: 'tick' }
    })
  )
  const started = grok.events().find(item => item['type'] === 'turn.started')
  expect(started?.['startedBy']).toEqual({
    kind: 'vendor',
    cause: { what: 'monitor' }
  })
})

test('the process exit ends its background commands and helpers; schedules stay', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    toolCall('scheduler_create', 'call-s', { interval: '2m', prompt: 'p' })
  )
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-1',
      prompt: 'p',
      human_schedule: 'every 2 minutes'
    })
  )
  grok.feed(
    'in',
    method('_x.ai/task_backgrounded', {
      sessionUpdate: 'task_backgrounded',
      tool_call_id: 'call-b',
      task_id: 'bg-1',
      command: 'sleep 60'
    })
  )
  grok.feed(
    'in',
    method('_x.ai/task_backgrounded', {
      sessionUpdate: 'task_backgrounded',
      tool_call_id: 'call-d',
      task_id: 'bg-2',
      command: 'true'
    })
  )
  grok.feed(
    'in',
    method('_x.ai/task_completed', {
      sessionUpdate: 'task_completed',
      task_snapshot: { task_id: 'bg-2', exit_code: 0, kind: 'bash' }
    })
  )
  grok.feed(
    'in',
    toolCall('spawn_subagent', 'call-h', { prompt: 'x', description: 'x' })
  )
  grok.feed(
    'in',
    note({
      sessionUpdate: 'subagent_spawned',
      subagent_id: 'h-1',
      child_session_id: 'h-1',
      parent_session_id: parent,
      parent_prompt_id: 'p-c1',
      description: 'bg'
    })
  )
  endPrompt(grok, 'c1')
  const before = grok.work().length
  grok.exit(null, 'SIGTERM')
  const ended = grok.work().slice(before)
  expect(ended).toEqual([
    {
      type: 'work.ended',
      workId: 'bg-1',
      state: 'failed',
      raw: { exit: { code: null, signal: 'SIGTERM' } }
    },
    {
      type: 'work.ended',
      workId: 'h-1',
      state: 'failed',
      raw: { exit: { code: null, signal: 'SIGTERM' } }
    }
  ])
  // A second exit finds nothing left to end.
  grok.exit(null, 'SIGTERM')
  expect(grok.work().length).toBe(before + 2)
})

test('fires of a lasting schedule leave a bounded body', () => {
  const grok = start()
  prompt(grok, 'c1')
  grok.feed(
    'in',
    toolCall('scheduler_create', 'call-s', { interval: '1m', prompt: 'p' })
  )
  grok.feed(
    'in',
    method('_x.ai/scheduled_task_created', {
      sessionUpdate: 'scheduled_task_created',
      task_id: 'sched-1',
      prompt: 'p',
      human_schedule: 'every 1 minute'
    })
  )
  endPrompt(grok, 'c1')
  for (let index = 0; index < 100; index += 1) {
    const helper = `fire-${index}`
    // Every tenth fire finishes with no wake.
    const wakes = index % 10 !== 0
    grok.feed(
      'in',
      method('_x.ai/scheduled_task_fired', {
        sessionUpdate: 'scheduled_task_fired',
        task_id: 'sched-1',
        prompt: 'p',
        subagent_id: helper
      })
    )
    grok.feed(
      'in',
      note({
        sessionUpdate: 'subagent_spawned',
        subagent_id: helper,
        child_session_id: helper,
        parent_session_id: parent,
        description: 'loop: p'
      })
    )
    grok.feed(
      'in',
      note({
        sessionUpdate: 'subagent_finished',
        subagent_id: helper,
        child_session_id: helper,
        status: 'completed',
        output: 'TICK',
        will_wake: wakes
      })
    )
    if (!wakes) continue
    const wake = `subagent-completed-${helper}`
    grok.feed('in', {
      jsonrpc: '2.0',
      method: '_x.ai/queue/changed',
      params: { sessionId: parent, entries: [], runningPromptId: wake }
    })
    grok.feed(
      'in',
      note({
        sessionUpdate: 'agent_message_chunk',
        prompt_id: wake,
        content: { type: 'text', text: 'TICK' }
      })
    )
    grok.feed(
      'in',
      note({
        sessionUpdate: 'turn_completed',
        prompt_id: wake,
        stop_reason: 'end_turn'
      })
    )
    grok.feed('in', {
      jsonrpc: '2.0',
      method: '_x.ai/queue/changed',
      params: { sessionId: parent, entries: [] }
    })
  }
  const started = grok.events().filter(item => item['type'] === 'turn.started')
  expect(started.at(-1)?.['startedBy']).toEqual({
    kind: 'vendor',
    cause: { what: 'schedule', workId: 'sched-1' }
  })
  const ends = grok.outs.filter(
    item => item.type === 'turn-ended' && item.settled === true
  )
  const last = ends.at(-1)
  if (last?.type !== 'turn-ended' || last.settled !== true)
    throw new Error('no settle')
  expect(last.body.work).toEqual({
    schedules: { 'sched-1': expect.objectContaining({ runs: 100 }) },
    runningTasks: {},
    helperTasks: {},
    fireHelpers: {}
  })
})
