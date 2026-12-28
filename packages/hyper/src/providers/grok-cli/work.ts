import type { HeldWork, TurnCause } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'
import type { WorkOutput, WorkRequest, WorkResult } from '../contract.js'
import { record, text } from './state.js'

// Grok's held work (Grok CLI 1.0.116, all undocumented):
// - tasks: background commands and monitors (`_x.ai/task_backgrounded`,
//   `_x.ai/task_completed`, listed by `_x.ai/task/list`, ended by
//   `_x.ai/task/kill`), and helpers spawned in the background or by a
//   scheduled fire (`subagent_spawned` / `subagent_finished`, ended by
//   `_x.ai/subagent/cancel`);
// - schedules: `_x.ai/scheduled_task_created` / `_fired` / `_deleted`, ended
//   by `_x.ai/scheduler/delete`. Grok gives an app no list of them.
// Grok's own prompt queue is not reachable over ACP, so nothing is `queued`.

type Task = Extract<HeldWork, { kind: 'task' }>
type Schedule = Extract<HeldWork, { kind: 'schedule' }>

/** What the fold keeps about held work. The saved part is `GrokWorkMemo`. */
export type GrokWork = GrokWorkMemo & {
  /** `scheduler_create` calls not yet answered by `scheduled_task_created`. */
  pendingSchedules: {
    interval?: string
    toolCallId?: string
    turnId?: string
  }[]
  /** One background flag per `spawn_subagent` call not yet spawned. */
  spawns: boolean[]
  /** Work commands written to Grok, by command id. Rebuilt from outbound bytes. */
  requests: Record<string, WorkRequest>
}

/** Saved with the turn so a takeover or restart keeps what frames don't repeat. */
export type GrokWorkMemo = {
  schedules: Record<string, ScheduleMemo>
  /** Background command and monitor ids reported running and not yet ended. */
  runningTasks: Record<string, true>
  /** Helper ids reported as tasks and not yet ended. */
  helperTasks: Record<string, HelperMemo>
  /** A scheduled fire's helper, by subagent id: the schedule that started it. */
  fireHelpers: Record<string, string>
}

type ScheduleMemo = {
  intervalMs?: number
  runs: number
  createdInTurn?: string
  toolCallId?: string
}

type HelperMemo = { title?: string; createdInTurn?: string }

export const freshWork = (memo?: Partial<GrokWorkMemo>): GrokWork => ({
  schedules: structuredClone(memo?.schedules ?? {}),
  runningTasks: structuredClone(memo?.runningTasks ?? {}),
  helperTasks: structuredClone(memo?.helperTasks ?? {}),
  fireHelpers: structuredClone(memo?.fireHelpers ?? {}),
  pendingSchedules: [],
  spawns: [],
  requests: {}
})

export const savedWork = (work: GrokWork): GrokWorkMemo | undefined =>
  Object.keys(work.schedules).length === 0 &&
  Object.keys(work.runningTasks).length === 0 &&
  Object.keys(work.helperTasks).length === 0 &&
  Object.keys(work.fireHelpers).length === 0
    ? undefined
    : {
        schedules: structuredClone(work.schedules),
        runningTasks: structuredClone(work.runningTasks),
        helperTasks: structuredClone(work.helperTasks),
        fireHelpers: structuredClone(work.fireHelpers)
      }

/** A work event: the fold gives it its anchor and key. */
export type WorkEvent =
  | { type: 'work.changed'; work: HeldWork }
  | {
      type: 'work.ended'
      workId: string
      state: 'done' | 'failed' | 'cancelled'
      raw: JsonValue
    }

const units: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000
}

/**
 * The `interval` argument of Grok's `scheduler_create` (`<n>s|m|h|d`), in
 * milliseconds. Grok raises anything under 60 s to 60 s; the call's own
 * value is reported as given. Undefined for any other shape.
 */
export const intervalMs = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined
  const match = /^(\d+)([smhd])$/.exec(value.trim())
  if (match === null) return undefined
  const amount = Number(match[1])
  const unit = units[match[2] as string]
  return unit === undefined || !Number.isSafeInteger(amount)
    ? undefined
    : amount * unit
}

const instant = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : undefined
}

const toolName = (update: Record<string, unknown>): string | null =>
  text(record(record(update['_meta'])?.['x.ai/tool'])?.['name']) ??
  text(update['title'])

/** A parent tool call that makes held work: remember its arguments. */
export const noteToolCall = (
  work: GrokWork,
  update: Record<string, unknown>,
  turnId: string | null
): void => {
  if (update['sessionUpdate'] !== 'tool_call') return
  const input = record(update['rawInput']) ?? {}
  const name = toolName(update)
  const toolCallId = text(update['toolCallId'])
  if (name === 'scheduler_create')
    work.pendingSchedules.push({
      ...(typeof input['interval'] === 'string'
        ? { interval: input['interval'] }
        : {}),
      ...(toolCallId === null ? {} : { toolCallId }),
      ...(turnId === null ? {} : { turnId })
    })
  // Grok's spawn tool runs in the background unless it says otherwise.
  if (name === 'spawn_subagent' || name === 'task')
    work.spawns.push(input['background'] !== false)
}

/** `_x.ai/task_backgrounded`: a command or monitor now running on its own. */
export const taskBackgrounded = (
  work: GrokWork,
  update: Record<string, unknown>,
  turnId: string | null
): WorkEvent | null => {
  const workId = text(update['task_id'])
  if (workId === null) return null
  work.runningTasks[workId] = true
  const monitor = text(update['monitor_description']) !== null
  const command = text(update['command'])
  const outputPath = text(update['output_file'])
  const title = text(update['description'])
  const toolCallId = text(update['tool_call_id'])
  const task: Task = {
    kind: 'task',
    workId,
    state: 'running',
    what: monitor ? 'monitor' : 'command',
    ...(command === null ? {} : { command }),
    ...(outputPath === null ? {} : { outputPath }),
    ...(title === null ? {} : { title }),
    ...(toolCallId === null ? {} : { toolCallId }),
    ...(turnId === null ? {} : { createdInTurn: turnId }),
    raw: update as JsonValue
  }
  return { type: 'work.changed', work: task }
}

/** How Grok's snapshot of an ended task reads as Hyper's end state. */
const taskEnd = (
  snapshot: Record<string, unknown>
): 'done' | 'failed' | 'cancelled' => {
  if (
    snapshot['explicitly_killed'] === true ||
    text(snapshot['signal']) !== null
  )
    return 'cancelled'
  const code = snapshot['exit_code']
  return typeof code === 'number' && code !== 0 ? 'failed' : 'done'
}

/** `_x.ai/task_completed`: the task's last state, then its end. */
export const taskCompleted = (
  work: GrokWork,
  update: Record<string, unknown>
): WorkEvent[] => {
  const snapshot = record(update['task_snapshot'])
  const workId = text(snapshot?.['task_id'])
  if (snapshot === null || workId === null) return []
  delete work.runningTasks[workId]
  const state = taskEnd(snapshot)
  const code = snapshot['exit_code']
  const command = text(snapshot['command'])
  const outputPath = text(snapshot['output_file'])
  const title = text(snapshot['description'])
  const task: Task = {
    kind: 'task',
    workId,
    state,
    what: snapshot['kind'] === 'monitor' ? 'monitor' : 'command',
    ...(command === null ? {} : { command }),
    ...(typeof code === 'number' && Number.isSafeInteger(code)
      ? { exitCode: code }
      : {}),
    ...(outputPath === null ? {} : { outputPath }),
    ...(title === null ? {} : { title }),
    raw: update as JsonValue
  }
  return [
    { type: 'work.changed', work: task },
    { type: 'work.ended', workId, state, raw: update as JsonValue }
  ]
}

/**
 * The process exit: its background commands, monitors and helpers end with it.
 * Schedules stay; Grok keeps them for the next process.
 */
export const endAtExit = (
  work: GrokWork,
  exit: { code: number | null; signal: string | null }
): WorkEvent[] => {
  const raw = { exit: { code: exit.code, signal: exit.signal } }
  const ended: WorkEvent[] = [
    ...Object.keys(work.runningTasks),
    ...Object.keys(work.helperTasks)
  ].map(workId => ({ type: 'work.ended', workId, state: 'failed', raw }))
  work.runningTasks = {}
  work.helperTasks = {}
  return ended
}

/**
 * `subagent_spawned`: a helper is a task when it runs in the background
 * (Grok's spawn default) or a scheduled fire started it.
 */
export const helperSpawned = (
  work: GrokWork,
  update: Record<string, unknown>,
  turnId: string | null
): WorkEvent | null => {
  const workId = text(update['subagent_id']) ?? text(update['child_session_id'])
  if (workId === null) return null
  const fired = work.fireHelpers[workId] !== undefined
  const background = fired || (work.spawns.shift() ?? true)
  if (!background) return null
  const helperId = text(update['child_session_id']) ?? workId
  const title = text(update['description'])
  work.helperTasks[workId] = {
    ...(title === null ? {} : { title }),
    ...(turnId === null || fired ? {} : { createdInTurn: turnId })
  }
  return {
    type: 'work.changed',
    work: {
      kind: 'task',
      workId,
      state: 'running',
      what: 'agent',
      helperId,
      ...(title === null ? {} : { title }),
      ...(turnId === null || fired ? {} : { createdInTurn: turnId }),
      raw: update as JsonValue
    }
  }
}

/** `subagent_finished`: a helper task's end, by Grok's status. */
export const helperFinished = (
  work: GrokWork,
  update: Record<string, unknown>
): WorkEvent | null => {
  const workId = text(update['subagent_id']) ?? text(update['child_session_id'])
  // A fire with no wake never needs its schedule again.
  if (workId !== null && update['will_wake'] === false)
    delete work.fireHelpers[workId]
  if (workId === null || work.helperTasks[workId] === undefined) return null
  delete work.helperTasks[workId]
  const status = text(update['status'])
  const state =
    status === 'completed'
      ? 'done'
      : status === 'cancelled' || status === 'canceled'
        ? 'cancelled'
        : 'failed'
  return { type: 'work.ended', workId, state, raw: update as JsonValue }
}

const scheduleOf = (
  work: GrokWork,
  workId: string,
  update: Record<string, unknown>
): Schedule => {
  const memo = work.schedules[workId] ?? { runs: 0 }
  const prompt = text(update['prompt'])
  const title = text(update['human_schedule'])
  const nextAt = instant(update['next_fire_at'])
  return {
    kind: 'schedule',
    workId,
    state: 'pending',
    ...(prompt === null ? {} : { prompt }),
    ...(title === null ? {} : { title }),
    ...(memo.intervalMs === undefined
      ? {}
      : { when: { kind: 'every', intervalMs: memo.intervalMs } }),
    ...(nextAt === undefined ? {} : { nextAt }),
    ...(memo.runs > 0 ? { runs: memo.runs } : {}),
    ...(memo.createdInTurn === undefined
      ? {}
      : { createdInTurn: memo.createdInTurn }),
    ...(memo.toolCallId === undefined ? {} : { toolCallId: memo.toolCallId }),
    raw: update as JsonValue
  }
}

/**
 * `_x.ai/scheduled_task_created`: a new schedule, or one Grok armed again
 * when the session reopened. The interval comes only from the creating
 * call's own `interval` argument; Grok's `human_schedule` is the title.
 */
export const scheduleCreated = (
  work: GrokWork,
  update: Record<string, unknown>,
  replay: boolean
): WorkEvent | null => {
  const workId = text(update['task_id'])
  if (workId === null) return null
  const known = work.schedules[workId]
  // A replayed history frame (`isReplay`) is no new creation.
  const call =
    replay || known !== undefined ? undefined : work.pendingSchedules.shift()
  const interval = intervalMs(call?.interval)
  work.schedules[workId] = {
    runs: known?.runs ?? 0,
    ...(known?.intervalMs !== undefined
      ? { intervalMs: known.intervalMs }
      : interval === undefined
        ? {}
        : { intervalMs: interval }),
    ...(known?.createdInTurn !== undefined
      ? { createdInTurn: known.createdInTurn }
      : call?.turnId === undefined
        ? {}
        : { createdInTurn: call.turnId }),
    ...(known?.toolCallId !== undefined
      ? { toolCallId: known.toolCallId }
      : call?.toolCallId === undefined
        ? {}
        : { toolCallId: call.toolCallId })
  }
  return { type: 'work.changed', work: scheduleOf(work, workId, update) }
}

/** `_x.ai/scheduled_task_fired`: one more run; its helper is a task. */
export const scheduleFired = (
  work: GrokWork,
  update: Record<string, unknown>,
  firedAt: number | undefined
): WorkEvent | null => {
  const workId = text(update['task_id'])
  if (workId === null) return null
  const memo = work.schedules[workId] ?? { runs: 0 }
  memo.runs += 1
  work.schedules[workId] = memo
  const helper = text(update['subagent_id'])
  if (helper !== null) work.fireHelpers[helper] = workId
  const schedule = scheduleOf(work, workId, update)
  return {
    type: 'work.changed',
    work: firedAt === undefined ? schedule : { ...schedule, lastAt: firedAt }
  }
}

/** `_x.ai/scheduled_task_deleted`: a delete is a cancel; any other reason ends it as done. */
export const scheduleDeleted = (
  work: GrokWork,
  update: Record<string, unknown>
): WorkEvent | null => {
  const workId = text(update['task_id'])
  if (workId === null) return null
  delete work.schedules[workId]
  for (const [helper, schedule] of Object.entries(work.fireHelpers))
    if (schedule === workId) delete work.fireHelpers[helper]
  return {
    type: 'work.ended',
    workId,
    state: text(update['reason']) === 'deleted' ? 'cancelled' : 'done',
    raw: update as JsonValue
  }
}

const promptPrefix = (prompt: string, prefix: string): string | null =>
  prompt.startsWith(prefix) && prompt.length > prefix.length
    ? prompt.slice(prefix.length)
    : null

/** Why Grok started a turn, read from its prompt id. */
export const causeOf = (
  work: GrokWork,
  prompt: string,
  promptText: string | null
): TurnCause | undefined => {
  const task = promptPrefix(prompt, 'task-completed-')
  if (task !== null) return { what: 'task-done', workId: task }
  if (promptPrefix(prompt, 'notifications-') !== null) {
    const monitor =
      promptText === null
        ? null
        : (/<monitor-event task_id="([^"]+)">/.exec(promptText)?.[1] ?? null)
    return monitor === null
      ? { what: 'monitor' }
      : { what: 'monitor', workId: monitor }
  }
  const helper = promptPrefix(prompt, 'subagent-completed-')
  if (helper !== null) {
    const schedule = work.fireHelpers[helper]
    // The wake is the fire's last use: drop it, so a lasting schedule keeps no trail.
    delete work.fireHelpers[helper]
    return schedule === undefined
      ? { what: 'helper-done', workId: helper }
      : { what: 'schedule', workId: schedule }
  }
  return undefined
}

/**
 * A work command's request id carries the command and what it asked:
 * `<command id>#<op>#<work id>`, so the answer can be read without a guess.
 */
export const workRequestId = (
  commandId: string,
  request: WorkRequest
): string =>
  `${commandId}#${request.op}#${encodeURIComponent('workId' in request ? request.workId : '')}`

export const workRequestOf = (
  id: unknown
): { commandId: string; request: WorkRequest } | null => {
  if (typeof id !== 'string' || !id.startsWith('work/')) return null
  const [commandId, op, workId] = id.split('#')
  if (commandId === undefined || op === undefined) return null
  const decoded = decodeURIComponent(workId ?? '')
  if (op === 'list') return { commandId, request: { op } }
  if (op === 'cancel' || op === 'read-output')
    return decoded.length === 0
      ? null
      : { commandId, request: { op, workId: decoded } }
  return null
}

/** The method and parameters Grok takes for a work request, or why not. */
export const workCall = (
  work: GrokWork,
  sessionId: string,
  request: WorkRequest
):
  | { method: string; params: Record<string, unknown> }
  | { refused: string } => {
  if (request.op === 'list' || request.op === 'read-output')
    return { method: '_x.ai/task/list', params: { sessionId } }
  if (request.op === 'cancel') {
    if (work.schedules[request.workId] !== undefined)
      return {
        method: '_x.ai/scheduler/delete',
        params: { sessionId, taskId: request.workId }
      }
    if (work.helperTasks[request.workId] !== undefined)
      return {
        method: '_x.ai/subagent/cancel',
        params: { sessionId, subagentId: request.workId }
      }
    return {
      method: '_x.ai/task/kill',
      params: { sessionId, taskId: request.workId }
    }
  }
  if (request.op === 'cancel-all')
    return { refused: 'Grok has no call that cancels all its held work.' }
  return { refused: 'Grok holds no queued messages an app can reach.' }
}

const taskRows = (result: unknown): Record<string, unknown>[] => {
  const body = record(result)
  const tasks = record(body?.['result'])?.['tasks'] ?? body?.['tasks']
  return Array.isArray(tasks)
    ? tasks.flatMap(item => {
        const row = record(item)
        return row === null ? [] : [row]
      })
    : []
}

/** Grok's answer to a work request, as the `work-result` the manager waits for. */
export const workResultOf = (
  work: GrokWork,
  sessionId: string | null,
  request: WorkRequest,
  frame: { result?: unknown; error?: unknown }
): WorkResult => {
  if (frame.error !== undefined)
    return {
      refused: {
        code: 'grok-work-failed',
        message:
          text(record(frame.error)?.['message']) ?? 'Grok refused the request.',
        raw: (frame.error ?? null) as JsonValue
      }
    }
  if (request.op === 'list') {
    // A background command or monitor of this session that has not ended.
    // Helpers aren't in Grok's list: the running ones Grok announced are.
    const tasks: HeldWork[] = taskRows(frame.result).flatMap(row => {
      const workId = text(row['task_id'])
      if (
        workId === null ||
        row['is_backgrounded'] !== true ||
        row['completed'] === true ||
        (sessionId !== null &&
          text(row['owner_session_id']) !== null &&
          row['owner_session_id'] !== sessionId)
      )
        return []
      const command = text(row['command'])
      const outputPath = text(row['output_file'])
      const title = text(row['description'])
      return [
        {
          kind: 'task' as const,
          workId,
          state: 'running' as const,
          what:
            row['kind'] === 'monitor'
              ? ('monitor' as const)
              : ('command' as const),
          ...(command === null ? {} : { command }),
          ...(outputPath === null ? {} : { outputPath }),
          ...(title === null ? {} : { title }),
          raw: row as JsonValue
        }
      ]
    })
    const helpers: HeldWork[] = Object.entries(work.helperTasks).map(
      ([workId, memo]) => ({
        kind: 'task',
        workId,
        state: 'running',
        what: 'agent',
        helperId: workId,
        ...(memo.title === undefined ? {} : { title: memo.title }),
        ...(memo.createdInTurn === undefined
          ? {}
          : { createdInTurn: memo.createdInTurn }),
        raw: { subagent_id: workId }
      })
    )
    return { op: 'list', work: [...tasks, ...helpers] }
  }
  if (request.op === 'read-output') {
    const row = taskRows(frame.result).find(
      item => item['task_id'] === request.workId
    )
    if (row === undefined || typeof row['output'] !== 'string')
      return {
        refused: {
          code: 'grok-work-unknown',
          message:
            "Grok lists no output for that id: only a command's or a monitor's."
        }
      }
    const total = row['output_total_bytes']
    const output: WorkOutput = {
      output: row['output'],
      ...(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0
        ? { totalBytes: total }
        : {}),
      ...(typeof row['truncated'] === 'boolean'
        ? { truncated: row['truncated'] }
        : {})
    }
    return { op: 'read-output', output }
  }
  return { op: 'cancel', raw: (frame.result ?? null) as JsonValue }
}
