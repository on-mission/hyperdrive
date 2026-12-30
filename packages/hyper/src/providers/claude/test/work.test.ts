import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'
import { notificationCause } from '../work.js'

const start = () => {
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.ready = true
  state.controlsTasks = true
  const keeper = new FakeKeeper()
  const apply = (value: unknown) => {
    keeper.inbound(`${JSON.stringify(value)}\n`)
    const frame = keeper.record.at(-1)
    if (frame?.kind !== 'bytes') throw new Error('Missing frame')
    return provider.agent.fold.apply(state, frame, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: frame.stamp.seq,
        byteOffset
      })
    }).out
  }
  const work = (out: readonly { type: string }[]) =>
    out.flatMap(item => {
      const event = (item as { event?: { type: string } }).event
      return event !== undefined &&
        (event.type === 'work.changed' || event.type === 'work.ended')
        ? [event]
        : []
    })
  return { provider, state, apply, work }
}
const message = (value: Record<string, unknown>) => ({
  kind: 'message',
  message: value
})
const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
  message({
    type: 'assistant',
    uuid: `a-${id}`,
    parent_tool_use_id: null,
    message: {
      id: `m-${id}`,
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input }]
    }
  })
const toolResult = (id: string, result: unknown) =>
  message({
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]
    },
    tool_use_result: result
  })

test("a task-notification prompt names a monitor's line or a task's end by its exact tags only", () => {
  expect(
    notificationCause(
      '<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor event: "x"</summary>\n<event>EVENT1\nEVENT2</event>\n</task-notification>'
    )
  ).toEqual({ what: 'monitor', workId: 'b1' })
  expect(
    notificationCause(
      '<task-notification>\n<task-id>b2</task-id>\n<tool-use-id>t</tool-use-id>\n<output-file>/f</output-file>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>'
    )
  ).toEqual({ what: 'task-done', workId: 'b2' })
  expect(notificationCause('Reply with WOKE.')).toBeUndefined()
  expect(
    notificationCause(
      '<task-notification>\nsome words\n<task-id>b3</task-id>\n</task-notification>'
    )
  ).toEqual({ what: 'other' })
  expect(
    notificationCause(
      '<task-notification>\n<summary>no id</summary>\n<event>e</event>\n</task-notification>'
    )
  ).toEqual({ what: 'other' })
})

test('a background shell is a task from its start to its end; a foreground one is not', () => {
  const { state, apply, work } = start()
  state.turn = 't1'
  state.promptStarts['t1'] = true
  apply(
    toolUse('tool-1', 'Bash', { command: 'sleep 30', run_in_background: true })
  )
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'task_started',
          task_id: 'b1',
          run_id: 'r1',
          tool_use_id: 'tool-1',
          description: 'sleep',
          task_type: 'local_bash',
          is_backgrounded: true
        })
      )
    )
  ).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({
        kind: 'task',
        workId: 'b1',
        state: 'running',
        what: 'command',
        command: 'sleep 30',
        createdInTurn: 't1',
        toolCallId: 'tool-1',
        title: 'sleep'
      })
    }
  ])
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'task_started',
          task_id: 'f1',
          task_type: 'local_bash',
          is_backgrounded: false
        })
      )
    )
  ).toEqual([])
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'task_notification',
          task_id: 'b1',
          status: 'completed',
          output_file: '/tmp/b1.output'
        })
      )
    )
  ).toEqual([
    {
      type: 'work.ended',
      workId: 'b1',
      state: 'done',
      raw: expect.objectContaining({ output_file: '/tmp/b1.output' })
    }
  ])
})

test('a Monitor is a monitor task, and a task backgrounded later is reported then', () => {
  const { state, apply, work } = start()
  state.turn = 't1'
  state.promptStarts['t1'] = true
  apply(
    toolUse('tool-2', 'Monitor', { command: 'tail -f x', description: 'm' })
  )
  const started = work(
    apply(
      message({
        type: 'system',
        subtype: 'task_started',
        task_id: 'm1',
        tool_use_id: 'tool-2',
        task_type: 'local_bash',
        is_backgrounded: false
      })
    )
  )
  expect(started).toEqual([])
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'task_updated',
          task_id: 'm1',
          patch: { is_backgrounded: true }
        })
      )
    )
  ).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({ workId: 'm1', what: 'monitor' })
    }
  ])
})

test('crons and wakeups come from the Stop hook list and the model’s own tool results', () => {
  const { state, apply, work } = start()
  state.turn = 't1'
  state.promptStarts['t1'] = true
  apply(
    toolUse('tool-3', 'CronCreate', { cron: '*/1 * * * *', prompt: 'TICK' })
  )
  expect(
    work(
      apply(
        toolResult('tool-3', {
          id: 'c1',
          humanSchedule: 'Every minute',
          recurring: true,
          nextFireAt: 1000.5
        })
      )
    )
  ).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({
        kind: 'schedule',
        workId: 'c1',
        state: 'pending',
        prompt: 'TICK',
        title: 'Every minute',
        when: { kind: 'cron', expression: '*/1 * * * *' },
        nextAt: 1000,
        toolCallId: 'tool-3'
      })
    }
  ])
  const hook = (crons: unknown[]) => ({
    kind: 'stop-hook',
    value: { hook_event_name: 'Stop', session_crons: crons }
  })
  const listed = work(
    apply(
      hook([
        {
          id: 'c1',
          schedule: '*/1 * * * *',
          recurring: true,
          prompt: 'TICK',
          next_fire_at: 1000.5
        },
        {
          id: 'w1',
          schedule: '28 14 * * *',
          recurring: false,
          prompt: 'WOKE',
          loop: true,
          next_fire_at: 2000
        }
      ])
    )
  )
  // Claude's own list entry becomes c1's raw; the tool call and title stay.
  expect(listed).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({
        workId: 'c1',
        toolCallId: 'tool-3',
        title: 'Every minute',
        when: { kind: 'cron', expression: '*/1 * * * *' },
        raw: expect.objectContaining({ next_fire_at: 1000.5 })
      })
    },
    {
      type: 'work.changed',
      work: expect.objectContaining({
        workId: 'w1',
        when: { kind: 'once', at: 2000 },
        prompt: 'WOKE'
      })
    }
  ])
  apply(toolUse('tool-4', 'CronDelete', { id: 'c1' }))
  expect(work(apply(toolResult('tool-4', { id: 'c1' })))).toEqual([
    expect.objectContaining({
      type: 'work.ended',
      workId: 'c1',
      state: 'cancelled'
    })
  ])
  expect(work(apply(hook([])))).toEqual([
    expect.objectContaining({ type: 'work.ended', workId: 'w1', state: 'done' })
  ])
})

test("a turn Claude starts says why: a schedule's fire, a monitor's line, a task's end", () => {
  const { apply } = start()
  const started = (out: readonly { type: string }[]) =>
    out.flatMap(item => {
      const event = (item as { event?: { type: string; startedBy?: unknown } })
        .event
      return event?.type === 'turn.started' ? [event.startedBy] : []
    })
  expect(
    started(
      apply(
        message({
          type: 'command_lifecycle',
          command_uuid: 'w1',
          state: 'started',
          wakeup_source: 'loop_wakeup'
        })
      )
    )
  ).toEqual([{ kind: 'vendor', cause: { what: 'schedule' } }])
  apply(message({ type: 'result', subtype: 'success', is_error: false }))
  apply({
    kind: 'prompt-submit',
    value: {
      hook_event_name: 'UserPromptSubmit',
      prompt:
        '<task-notification>\n<task-id>m1</task-id>\n<summary>s</summary>\n<event>E</event>\n</task-notification>'
    }
  })
  expect(
    started(
      apply(
        message({
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-2' } }
        })
      )
    )
  ).toEqual([{ kind: 'vendor', cause: { what: 'monitor', workId: 'm1' } }])
  apply(message({ type: 'result', subtype: 'success', is_error: false }))
  apply(
    message({
      type: 'system',
      subtype: 'task_started',
      task_id: 'b9',
      run_id: 'run-9',
      task_type: 'local_bash',
      is_backgrounded: true
    })
  )
  apply(
    message({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'b9',
      status: 'completed'
    })
  )
  apply(
    message({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-3' } }
    })
  )
  const completed = apply(
    message({
      type: 'result',
      subtype: 'success',
      is_error: false,
      origin: {
        kind: 'task-notification',
        producer: 'session-task',
        runId: 'run-9'
      }
    })
  ).flatMap(item => {
    const event = (item as { event?: { type: string } }).event
    return event?.type === 'turn.completed' ? [event] : []
  })
  expect(completed).toEqual([
    expect.objectContaining({ cause: { what: 'task-done', workId: 'b9' } })
  ])
})

test("work controls are Claude's own stop_task and get_task_output; schedules and lists are refused", () => {
  const { provider, state, apply } = start()
  const encode = (
    request: Parameters<typeof provider.agent.driver.encode>[1]
  ) => provider.agent.driver.encode(state, request, 'work/c1')
  const frames = (encoded: ReturnType<typeof encode>) =>
    Array.isArray(encoded)
      ? encoded.map(item =>
          'bytes' in item
            ? JSON.parse(Buffer.from(item.bytes).toString())
            : item
        )
      : encoded
  expect(
    frames(encode({ type: 'work', request: { op: 'cancel', workId: 'b1' } }))
  ).toEqual([
    {
      kind: 'control',
      id: 'work/work/c1/cancel',
      method: 'stopTask',
      value: 'b1'
    }
  ])
  expect(
    frames(
      encode({ type: 'work', request: { op: 'read-output', workId: 'b1' } })
    )
  ).toEqual([
    {
      kind: 'control',
      id: 'work/work/c1/read-output',
      method: 'getTaskOutput',
      value: 'b1'
    }
  ])
  state.work.schedules['c9'] = { kind: 'schedule' }
  expect(
    encode({ type: 'work', request: { op: 'cancel', workId: 'c9' } })
  ).toMatchObject({
    refused: { code: 'claude-work-unsupported' }
  })
  expect(encode({ type: 'work', request: { op: 'list' } })).toMatchObject({
    refused: { code: 'claude-work-unsupported' }
  })
  state.controlsTasks = false
  expect(
    encode({ type: 'work', request: { op: 'cancel', workId: 'b1' } })
  ).toMatchObject({
    refused: { code: 'restart-required' }
  })
  expect(
    apply({
      kind: 'control-result',
      id: 'work/work/c1/read-output',
      result: { output: 'DONE\n', total_bytes: 5, truncated: false }
    })
  ).toContainEqual({
    type: 'work-result',
    commandId: 'work/c1',
    result: {
      op: 'read-output',
      output: { output: 'DONE\n', totalBytes: 5, truncated: false }
    }
  })
  expect(
    apply({
      kind: 'control-error',
      id: 'work/work/c1/cancel',
      message: 'No task found'
    })
  ).toContainEqual(
    expect.objectContaining({
      type: 'work-result',
      commandId: 'work/c1',
      result: { refused: expect.anything() }
    })
  )
})

test("a task Claude's list names before its start frame gets the start frame's full record", () => {
  const { state, apply, work } = start()
  state.turn = 't1'
  state.promptStarts['t1'] = true
  apply(toolUse('tool-5', 'Monitor', { command: 'tail -f x' }))
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'm5', task_type: 'local_bash', description: 'm' }]
        })
      )
    )
  ).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({ workId: 'm5', what: 'command' })
    }
  ])
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'task_started',
          task_id: 'm5',
          tool_use_id: 'tool-5',
          task_type: 'local_bash',
          description: 'm',
          is_backgrounded: true
        })
      )
    )
  ).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({
        workId: 'm5',
        what: 'monitor',
        toolCallId: 'tool-5'
      })
    }
  ])
})

test('when the Claude process ends, its background agents end with it; its shells stay listed', () => {
  const { apply, work } = start()
  const started = (taskId: string, taskType: string) =>
    apply(
      message({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        task_type: taskType,
        is_backgrounded: true
      })
    )
  started('a1', 'local_agent')
  started('b1', 'local_bash')
  expect(
    work(
      apply({ kind: 'process-exit', exit: { status: null, signal: 'SIGKILL' } })
    )
  ).toEqual([
    {
      type: 'work.ended',
      workId: 'a1',
      state: 'failed',
      raw: { kind: 'process-exit', exit: { status: null, signal: 'SIGKILL' } }
    }
  ])
})

test('a list Claude sends just after a task ended does not bring it back', () => {
  const { apply, work } = start()
  apply(
    message({
      type: 'system',
      subtype: 'task_started',
      task_id: 'b2',
      task_type: 'local_bash',
      is_backgrounded: true
    })
  )
  apply(
    message({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'b2',
      status: 'stopped'
    })
  )
  expect(
    work(
      apply(
        message({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'b2', task_type: 'local_bash' }]
        })
      )
    )
  ).toEqual([])
})

test('200 tasks leave a bounded saved body', () => {
  const { state, apply } = start()
  state.turn = 't1'
  state.promptStarts['t1'] = true
  for (let index = 0; index < 200; index++) {
    apply(
      message({
        type: 'system',
        subtype: 'task_started',
        task_id: `task-${index}`,
        run_id: `run-${index}`,
        task_type: 'local_bash',
        is_backgrounded: true
      })
    )
    apply(
      message({
        type: 'system',
        subtype: 'task_notification',
        task_id: `task-${index}`,
        status: 'completed'
      })
    )
  }
  const ended = apply(
    message({
      type: 'result',
      subtype: 'success',
      is_error: false,
      user_message_uuids: ['t1']
    })
  ).find(item => item.type === 'turn-ended')
  const body = (ended as { body?: { work?: typeof state.work } } | undefined)
    ?.body
  expect(Object.keys(body?.work?.ended ?? {})).toHaveLength(64)
  expect(Object.keys(body?.work?.runs ?? {})).toHaveLength(64)
  expect(Object.keys(body?.work?.tasks ?? {})).toHaveLength(0)
  expect(body?.work?.ended?.['task-199']).toBe(true)
  expect(body?.work?.ended?.['task-0']).toBeUndefined()
})
