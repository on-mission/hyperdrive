import type { HeldWork, TurnCause } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'

type Frame = Record<string, unknown>

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const epoch = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined

/** What a Claude background task is, from its own task type and tool. */
export const taskWhat = (
  taskType: unknown,
  toolName: string | undefined
): 'command' | 'agent' | 'monitor' | 'other' =>
  taskType === 'local_agent'
    ? 'agent'
    : taskType === 'local_bash'
      ? toolName === 'Monitor'
        ? 'monitor'
        : 'command'
      : 'other'

/**
 * A background task as `HeldWork`, from Claude's `task_started` (or a
 * `background_tasks_changed` entry). Only fields Claude gives are set.
 */
export const taskWork = (input: {
  frame: Frame
  toolName: string | undefined
  command: string | undefined
  turnId: string | null
}): HeldWork => {
  const { frame } = input
  const what = taskWhat(frame['task_type'], input.toolName)
  const toolCallId = text(frame['tool_use_id'])
  const title = text(frame['description'])
  return {
    kind: 'task',
    workId: String(frame['task_id']),
    state: 'running',
    what,
    ...(input.turnId === null ? {} : { createdInTurn: input.turnId }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(title === undefined ? {} : { title }),
    ...(what === 'command' && input.command !== undefined
      ? { command: input.command }
      : {}),
    ...(what === 'agent' && toolCallId !== undefined
      ? { helperId: toolCallId }
      : {}),
    raw: frame as JsonValue
  }
}

/** How Claude says a task ended, in Hyper's three end states. */
export const taskEndState = (
  status: unknown
): 'done' | 'failed' | 'cancelled' =>
  status === 'completed'
    ? 'done'
    : status === 'stopped' || status === 'killed'
      ? 'cancelled'
      : 'failed'

/**
 * A session cron as `HeldWork`, from one entry of the Stop hook's
 * `session_crons` ({ id, schedule, recurring, prompt, next_fire_at?, loop? }).
 */
export const scheduleWork = (entry: Frame): HeldWork | undefined => {
  const workId = text(entry['id'])
  if (workId === undefined) return undefined
  const expression = text(entry['schedule'])
  const nextAt = epoch(entry['next_fire_at'])
  const prompt =
    typeof entry['prompt'] === 'string' ? entry['prompt'] : undefined
  const when =
    entry['recurring'] === true
      ? expression === undefined
        ? undefined
        : { kind: 'cron' as const, expression }
      : entry['recurring'] === false
        ? {
            kind: 'once' as const,
            ...(nextAt === undefined ? {} : { at: nextAt })
          }
        : undefined
  return {
    kind: 'schedule',
    workId,
    state: 'pending',
    ...(prompt === undefined ? {} : { prompt }),
    ...(when === undefined ? {} : { when }),
    ...(nextAt === undefined ? {} : { nextAt }),
    raw: entry as JsonValue
  }
}

/**
 * A cron the model just created, from CronCreate's own result
 * ({ id, humanSchedule, recurring, nextFireAt, ... }) and its input
 * ({ cron, prompt, recurring }).
 */
export const createdScheduleWork = (input: {
  result: Frame
  toolInput: Frame
  toolCallId: string
  turnId: string | null
}): HeldWork | undefined => {
  const workId = text(input.result['id'])
  if (workId === undefined) return undefined
  const recurring = input.result['recurring']
  const expression = text(input.toolInput['cron'])
  const nextAt = epoch(input.result['nextFireAt'])
  const prompt =
    typeof input.toolInput['prompt'] === 'string'
      ? input.toolInput['prompt']
      : undefined
  const title = text(input.result['humanSchedule'])
  const when =
    recurring === true
      ? expression === undefined
        ? undefined
        : { kind: 'cron' as const, expression }
      : recurring === false
        ? {
            kind: 'once' as const,
            ...(nextAt === undefined ? {} : { at: nextAt })
          }
        : undefined
  return {
    kind: 'schedule',
    workId,
    state: 'pending',
    toolCallId: input.toolCallId,
    ...(input.turnId === null ? {} : { createdInTurn: input.turnId }),
    ...(title === undefined ? {} : { title }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(when === undefined ? {} : { when }),
    ...(nextAt === undefined ? {} : { nextAt }),
    raw: input.result as JsonValue
  }
}

/**
 * Why Claude started a turn, from the exact tags of its own
 * `<task-notification>` prompt and nothing else: the whole prompt is one
 * such element whose children are tags, the `<task-id>` value names the
 * work, an `<event>` child makes it a monitor's line and a `<status>`
 * child a task's end. Free text is never read; anything else is `other`.
 */
export const notificationCause = (prompt: string): TurnCause | undefined => {
  const whole = /^<task-notification>\n([\s\S]*)\n<\/task-notification>$/.exec(
    prompt
  )
  if (whole === null) return undefined
  const body = whole[1] ?? ''
  const tags = new Map<string, string>()
  const child = /<([a-z][a-z-]*)>([\s\S]*?)<\/\1>(\n|$)/gy
  let at = 0
  for (;;) {
    child.lastIndex = at
    const match = child.exec(body)
    if (match === null) break
    tags.set(match[1] ?? '', match[2] ?? '')
    at = child.lastIndex
    if (at >= body.length) break
  }
  if (at < body.length) return { what: 'other' }
  const workId = tags.get('task-id')
  if (workId === undefined || workId.length === 0) return { what: 'other' }
  if (tags.has('event')) return { what: 'monitor', workId }
  if (tags.has('status')) return { what: 'task-done', workId }
  return { what: 'other' }
}

/**
 * The most recent 64 entries of a record kept in the saved body: the ended
 * task ids (only for a list that comes just after a task's end) and the
 * run ids (to name a task's wake, which comes soon after or never).
 */
export const latest = <T>(record: Record<string, T>): Record<string, T> => {
  const keys = Object.keys(record)
  if (keys.length <= 64) return record
  return Object.fromEntries(keys.slice(-64).map(key => [key, record[key] as T]))
}
