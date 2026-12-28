import { PlanId } from '../../events/plan-id.js'
import {
  commandToolSubject,
  type ImageRef,
  type ToolBody
} from '../../events/schema.js'
import { toolBody } from '../../events/tool.js'
import { GrokFileRead, type GrokOpenFileRead } from './file-read.js'
import type { GrokJsonObject } from './frames.js'
import { GrokMcpToolName } from './mcp-tool-name.js'
import { GrokPlan } from './plan.js'
import { GrokToolBody, type GrokToolBodyRead } from './tool-body.js'

/**
 * Grok's own tool calls, plans and todos, turned into Hyper events.
 * The mappers extract bodies, names and plan IDs. If a mapper drops a diff
 * or image for size, the event keeps the original. The same update always
 * gives the same events.
 */

type Read = 'no' | GrokOpenFileRead

type Seen = {
  emitted: string
  body: ToolBody
  read: Read
  /** The turn that opened this call. A later update stays on that turn. */
  turnId: string
  /** Set when a helper opened the call. Null is the main agent. */
  helperId: string | null
}

type Memory = {
  tools: Record<string, Seen>
  roles: Record<string, string>
  /** Still running after the turn. A notice can arrive before the start. */
  continues: Record<string, true>
  /** Ids this fold ended on Stop. A normal finish still shows its later end. */
  stopped: Record<string, true>
}

/** Open tool calls, so a reattach completes them on the turn that started them. */
export type SavedToolMemory = {
  tools: Array<{
    id: string
    turnId: string
    helperId: string | null
    emitted: string
    body: ToolBody
    read: { path: string | null } | null
  }>
  roles: Record<string, string>
  continues?: string[]
  stopped?: string[]
}

export type ToolEvent = { type: string; [field: string]: unknown }

export type MappedUpdate = {
  events: ToolEvent[]
}

export const freshToolMemory = (): Memory => ({
  tools: {},
  roles: {},
  continues: {},
  stopped: {}
})

/** An open call a saved record still has, so a repair can close it. */
export const seedOpenCall = (
  memory: Memory,
  call: { id: string; turnId: string; helperId?: string | null }
): void => {
  memory.tools[call.id] = {
    emitted: '',
    body: {},
    read: 'no',
    turnId: call.turnId,
    helperId: call.helperId ?? null
  }
}

/** The turn and helper a still-open call was started on, if this id is one. */
export const openTool = (
  memory: Memory,
  toolCallId: string
): { turnId: string; helperId: string | null } | null => {
  const seen = memory.tools[toolCallId]
  if (seen === undefined) return null
  return { turnId: seen.turnId, helperId: seen.helperId }
}

/** Open calls only. An empty memory is omitted from the saved body. */
export const saveToolMemory = (memory: Memory): SavedToolMemory | null => {
  const tools = Object.entries(memory.tools).map(([id, seen]) => ({
    id,
    turnId: seen.turnId,
    helperId: seen.helperId,
    emitted: seen.emitted,
    body: seen.body,
    read: seen.read === 'no' ? null : { path: seen.read.path ?? null }
  }))
  const continues = Object.keys(memory.continues)
  const stopped = Object.keys(memory.stopped)
  if (
    tools.length === 0 &&
    Object.keys(memory.roles).length === 0 &&
    continues.length === 0 &&
    stopped.length === 0
  )
    return null
  return {
    tools,
    roles: { ...memory.roles },
    ...(continues.length === 0 ? {} : { continues }),
    ...(stopped.length === 0 ? {} : { stopped })
  }
}

export const restoreToolMemory = (
  saved: SavedToolMemory | undefined
): Memory => {
  const memory = freshToolMemory()
  if (saved === undefined) return memory
  for (const tool of saved.tools) {
    memory.tools[tool.id] = {
      emitted: tool.emitted,
      body: tool.body,
      read: tool.read === null ? 'no' : { path: tool.read.path ?? undefined },
      turnId: tool.turnId,
      helperId: tool.helperId
    }
  }
  for (const id of saved.continues ?? []) memory.continues[id] = true
  for (const id of saved.stopped ?? []) memory.stopped[id] = true
  memory.roles = { ...saved.roles }
  return memory
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const grokObject = (value: Record<string, unknown>): GrokJsonObject =>
  value as GrokJsonObject

const contentText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(contentText).join('')
  const body = record(value)
  if (body === null) return ''
  if (typeof body['text'] === 'string') return body['text']
  if ('content' in body) return contentText(body['content'])
  return ''
}

const jsonText = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return '{}'
  }
}

/** Extract output text from Grok's tool result fields. */
const outputOf = (update: Record<string, unknown>): string => {
  const raw = record(update['rawOutput'])
  if (raw?.['type'] === 'MCP') {
    const output = raw['output']
    if (typeof output === 'string') return output
    const nested = record(output)
    if (nested !== null) {
      if (typeof nested['Error'] === 'string') return nested['Error']
      if ('Error' in nested) return jsonText(nested['Error'])
      if (typeof nested['OkayOutput'] === 'string') return nested['OkayOutput']
      if ('OkayOutput' in nested) return jsonText(nested['OkayOutput'])
    }
  }
  if (
    raw !== null &&
    typeof raw['output_for_prompt'] === 'string' &&
    raw['output_for_prompt'].length > 0
  )
    return raw['output_for_prompt']
  return contentText(update['content'])
}

const exitCodeOf = (update: Record<string, unknown>): number | null => {
  const raw = record(update['rawOutput'])
  const exit = raw?.['exit_code'] ?? raw?.['exitCode']
  return typeof exit === 'number' && Number.isInteger(exit) ? exit : null
}

/** A monitor tick can report exit 0 before the command has finished. */
const monitorTick = (update: Record<string, unknown>): boolean => {
  const raw = record(update['rawOutput'])
  const type = (text(raw?.['type']) ?? '').toLowerCase()
  if (type === 'monitor') return true
  const title = (text(update['title']) ?? '').toLowerCase()
  if (title === 'monitor' || title.startsWith('monitor ')) return true
  const variant = (
    text(record(update['rawInput'])?.['variant']) ?? ''
  ).toLowerCase()
  if (variant === 'monitor') return true
  const exit = exitCodeOf(update)
  if (exit !== null && exit !== 0) return false
  return /monitor started\s*\(\s*task\s+/iu.test(outputOf(update))
}

const commandKinds = new Set([
  'execute',
  'command',
  'bash',
  'shell',
  'terminal'
])
const commandNames = new Set(['run_terminal_command', 'bash', 'shell'])
const editKinds = new Set([
  'edit',
  'write',
  'patch',
  'file_change',
  'file-change'
])
const editNames = new Set([
  'edit',
  'write',
  'search_replace',
  'apply_patch',
  'str_replace'
])

const kindOf = (
  name: string,
  kind: string
): 'command' | 'file-change' | 'web-search' | 'mcp' | 'other' => {
  const toolName = name.toLowerCase()
  const toolKind = kind.toLowerCase()
  if (toolName === 'use_tool' || toolKind === 'mcp') return 'mcp'
  if (commandKinds.has(toolKind) || commandNames.has(toolName)) return 'command'
  if (editKinds.has(toolKind) || editNames.has(toolName)) return 'file-change'
  if (
    toolKind === 'web_search' ||
    toolKind === 'web-search' ||
    toolName === 'web_search' ||
    toolName === 'web_search_with_snippets' ||
    toolName.startsWith('web search')
  )
    return 'web-search'
  return 'other'
}

const subjectField = (
  body: Record<string, unknown> | null,
  keys: readonly string[]
): string | undefined => {
  if (body === null) return undefined
  for (const key of keys) {
    const value = text(body[key])
    if (value !== null) return value
  }
  return undefined
}

const subjectOf = (
  kind: ReturnType<typeof kindOf>,
  update: Record<string, unknown>
): string | undefined => {
  const raw = record(update['rawInput'])
  const applied = record(record(update['rawOutput'])?.['EditsApplied'])
  switch (kind) {
    case 'file-change':
      return (
        subjectField(raw, ['target_file', 'file_path', 'path']) ??
        subjectField(applied, ['absolute_path'])
      )
    case 'command': {
      const command = text(raw?.['command'])
      return command === null
        ? undefined
        : (commandToolSubject(command) ?? undefined)
    }
    case 'web-search':
      return subjectField(raw, ['query', 'url'])
    default:
      return subjectField(raw, [
        'target_file',
        'file_path',
        'path',
        'target_directory',
        'query',
        'url'
      ])
  }
}

const mcpCall = (rawInput: unknown): { name: string; input: string } | null => {
  const raw = record(rawInput)
  if (raw === null) return null
  const toolName = text(raw['tool_name']) ?? text(raw['toolName'])
  if (toolName === null) return null
  const args =
    raw['tool_input'] ??
    raw['toolInput'] ??
    raw['arguments'] ??
    raw['args'] ??
    {}
  return {
    name: GrokMcpToolName.displayName(GrokMcpToolName.parse(toolName)),
    input: jsonText(args)
  }
}

const patchText = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value
  const body = record(value)
  return body !== null && typeof body['text'] === 'string'
    ? body['text']
    : undefined
}

const contentItems = (update: Record<string, unknown>): unknown[] =>
  Array.isArray(update['content']) ? update['content'] : []

/** Diff text `GrokToolBody` refused, in the order the update carried it. */
const originalDiffs = (update: Record<string, unknown>): string[] => {
  const own = contentItems(update).flatMap(item => {
    const block = record(item)
    if (block?.['type'] !== 'diff') return []
    const text = patchText(block['patch'])
    return text === undefined ? [] : [text]
  })
  if (own.length > 0) return own
  const inherited = patchText(
    record(record(update['rawOutput'])?.['EditsApplied'])?.['patch']
  )
  return inherited === undefined ? [] : [inherited]
}

const originalImages = (
  update: Record<string, unknown>
): { data: string; mediaType?: string }[] =>
  contentItems(update).flatMap(item => {
    const block = record(item)
    if (block?.['type'] !== 'content') return []
    const image = record(block['content'])
    if (image?.['type'] !== 'image') return []
    const data =
      typeof image['data'] === 'string' && image['data'].length > 0
        ? image['data']
        : typeof image['uri'] === 'string' && image['uri'].length > 0
          ? image['uri']
          : null
    if (data === null) return []
    const mediaType = text(image['mimeType'])
    return [
      {
        data,
        ...(mediaType === null ? {} : { mediaType })
      }
    ]
  })

/**
 * Puts a diff or image `GrokToolBody` dropped back onto the body.
 * What it kept (a path, a file's before and after) stays.
 */
const withOriginals = (
  update: Record<string, unknown>,
  read: GrokToolBodyRead
): ToolBody => {
  if (read.drops.length === 0) return read.body
  let body = read.body
  if (read.drops.includes('diff-unstorable')) {
    const diffs = originalDiffs(update)
    const changes = body.changes ?? []
    if (diffs.length > 0 && changes.length > 0) {
      body = {
        ...body,
        changes: changes.map((change, index) => {
          const diff =
            diffs[index] ?? (diffs.length === 1 ? diffs[0] : undefined)
          return change.diff === undefined && diff !== undefined
            ? { ...change, diff }
            : change
        })
      }
    }
  }
  if (
    read.drops.includes('image-data-invalid') ||
    read.drops.includes('image-data-url-unreadable')
  ) {
    const originals = originalImages(update)
    const images: ImageRef[] = [...(body.images ?? [])]
    for (const original of originals) {
      const held = images.find(image => image.data === original.data)
      if (held !== undefined) continue
      const open = images.find(image => image.data === undefined)
      if (open !== undefined) {
        open.data = original.data
        if (original.mediaType !== undefined && open.mediaType === undefined)
          open.mediaType = original.mediaType
        continue
      }
      images.push({
        data: original.data,
        ...(original.mediaType === undefined
          ? {}
          : { mediaType: original.mediaType })
      })
    }
    if (images.length > 0) body = { ...body, images }
  }
  return body
}

const keptBody = (
  update: Record<string, unknown>,
  readPath: string | undefined
): ToolBody =>
  withOriginals(update, GrokToolBody.of(grokObject(update), readPath))

const readPathOf = (read: Read): string | undefined =>
  read === 'no' ? undefined : read.path

const metaOf = (
  update: Record<string, unknown>
): { name: string; kind: string } => {
  const meta = record(record(update['_meta'])?.['x.ai/tool'])
  return {
    name: text(meta?.['name']) ?? text(update['title']) ?? 'tool',
    kind: text(meta?.['kind']) ?? text(update['kind']) ?? ''
  }
}

const statusOf = (
  wire: string,
  exitCode: number | null
): 'completed' | 'failed' | 'stopped' => {
  if (wire === 'cancelled' || wire === 'canceled' || wire === 'stopped')
    return 'stopped'
  if (wire === 'failed' || wire === 'error') return 'failed'
  if (exitCode !== null && exitCode !== 0) return 'failed'
  return 'completed'
}

const planEvent = (
  turnId: string,
  plan: {
    planId: string
    state: 'snapshot' | 'cleared'
    text?: string
    steps?: unknown
  }
): ToolEvent => ({
  type: 'plan',
  state: plan.state,
  planId: plan.planId,
  turnId,
  ...(plan.text === undefined ? {} : { text: plan.text }),
  ...(plan.steps === undefined ? {} : { steps: plan.steps })
})

const placePlan = (
  memory: Memory,
  turnId: string,
  plan: {
    planId: string
    state: 'snapshot' | 'cleared'
    text?: string
    steps?: unknown
  }
): ToolEvent[] => {
  if (plan.state === 'cleared') {
    const role = PlanId.role(plan.planId)
    if (memory.roles[role] === plan.planId) delete memory.roles[role]
    return [planEvent(turnId, plan)]
  }
  const role = PlanId.role(plan.planId)
  const previous = memory.roles[role]
  memory.roles[role] = plan.planId
  const cleared =
    previous === undefined || previous === plan.planId
      ? []
      : [planEvent(turnId, { planId: previous, state: 'cleared' })]
  return [...cleared, planEvent(turnId, plan)]
}

const plansOf = (
  update: Record<string, unknown>,
  turnId: string,
  sessionId: string,
  memory: Memory,
  helperId: string | null
): MappedUpdate | null => {
  const kind = update['sessionUpdate']
  if (kind !== 'plan' && kind !== 'plan_removed' && kind !== 'plan_update')
    return null
  const read = GrokPlan.fromUpdate(
    kind,
    grokObject(update),
    sessionId,
    helperId
  )
  if (read === null) return { events: [] }
  return { events: placePlan(memory, turnId, read.plan) }
}

const todoPlans = (
  update: Record<string, unknown>,
  name: string,
  turnId: string,
  sessionId: string,
  memory: Memory,
  helperId: string | null
): { events: ToolEvent[] } => {
  const read = GrokPlan.fromTodos(grokObject(update), name)
  if (read === null) return { events: [] }
  return {
    events: placePlan(memory, turnId, {
      planId: PlanId.todos(sessionId, helperId),
      state: 'snapshot',
      steps: read.steps
    })
  }
}

const toolCall = (
  update: Record<string, unknown>,
  turnId: string,
  sessionId: string,
  memory: Memory,
  helperId: string | null
): MappedUpdate => {
  const toolCallId = text(update['toolCallId'])
  if (toolCallId === null || memory.stopped[toolCallId] === true)
    return { events: [] }
  const meta = metaOf(update)
  let name = meta.name
  let input = jsonText(update['rawInput'] ?? {})
  const kind = kindOf(name, meta.kind)
  if (kind === 'mcp') {
    const unwrapped = mcpCall(update['rawInput'])
    if (unwrapped !== null) {
      name = unwrapped.name
      input = unwrapped.input
    } else name = GrokMcpToolName.displayName(GrokMcpToolName.parse(name))
  }
  const existing = memory.tools[toolCallId]
  const read =
    existing === undefined
      ? (GrokFileRead.open(meta.name, meta.kind, grokObject(update)) ?? 'no')
      : existing.read === 'no'
        ? (GrokFileRead.open(meta.name, meta.kind, grokObject(update)) ?? 'no')
        : GrokFileRead.fill(existing.read, grokObject(update))
  const kept = keptBody(update, readPathOf(read))
  const todos = todoPlans(update, name, turnId, sessionId, memory, helperId)
  if (existing !== undefined) {
    existing.read = read
    existing.body = toolBody(kept, existing.body)
    return { events: todos.events }
  }
  memory.tools[toolCallId] = {
    emitted: '',
    body: kept,
    read,
    turnId,
    helperId
  }
  const subject = subjectOf(kind, update)
  return {
    events: [
      {
        type: 'tool.started',
        turnId,
        toolCallId,
        itemId: toolCallId,
        name,
        kind,
        input,
        ...(subject === undefined ? {} : { subject })
      },
      ...todos.events
    ]
  }
}

const terminalStatus = (wire: string | null): boolean =>
  wire === 'completed' ||
  wire === 'failed' ||
  wire === 'error' ||
  wire === 'cancelled' ||
  wire === 'canceled' ||
  wire === 'stopped'

/** A monitor tick is the command still running, so a Stop end is dropped. */
const releaseIfTicking = (
  memory: Memory,
  update: Record<string, unknown>
): boolean => {
  const toolCallId = text(update['toolCallId'])
  if (
    toolCallId === null ||
    !terminalStatus(text(update['status'])) ||
    !monitorTick(update)
  )
    return false
  delete memory.stopped[toolCallId]
  memory.continues[toolCallId] = true
  return true
}

const toolUpdate = (
  update: Record<string, unknown>,
  turnId: string,
  sessionId: string,
  memory: Memory,
  helperId: string | null
): MappedUpdate => {
  const toolCallId = text(update['toolCallId'])
  if (toolCallId === null) return { events: [] }
  const wire = text(update['status'])
  const terminal = terminalStatus(wire)
  const ticking = releaseIfTicking(memory, update)
  if (memory.stopped[toolCallId] === true) return { events: [] }
  const seen = memory.tools[toolCallId]
  const meta = metaOf(update)
  const read =
    seen === undefined
      ? (GrokFileRead.open(meta.name, meta.kind, grokObject(update)) ?? 'no')
      : seen.read === 'no'
        ? 'no'
        : GrokFileRead.fill(seen.read, grokObject(update))
  const kept = keptBody(update, readPathOf(read))
  const body = toolBody(kept, seen?.body ?? {})
  const output = outputOf(update)
  const name = meta.name
  const todos =
    terminal && !ticking
      ? todoPlans(update, name, turnId, sessionId, memory, helperId)
      : { events: [] }
  if (seen !== undefined) {
    seen.read = read
    seen.body = body
  }
  if (!terminal || ticking) {
    if (seen === undefined || output.length === 0) return { events: [] }
    if (!output.startsWith(seen.emitted)) {
      seen.emitted = output
      return { events: [] }
    }
    const suffix = output.slice(seen.emitted.length)
    seen.emitted = output
    if (suffix.length === 0) return { events: [] }
    return {
      events: [
        {
          type: 'tool.output',
          turnId,
          toolCallId,
          itemId: toolCallId,
          text: suffix
        }
      ]
    }
  }
  if (seen !== undefined) delete memory.tools[toolCallId]
  delete memory.continues[toolCallId]
  const exitCode = exitCodeOf(update)
  const status = statusOf(wire ?? 'completed', exitCode)
  return {
    events: [
      {
        type: 'tool.completed',
        turnId,
        toolCallId,
        itemId: toolCallId,
        status,
        output,
        ...body,
        ...(status === 'stopped' || exitCode === null ? {} : { exitCode })
      },
      ...todos.events
    ]
  }
}

const stampHelper = (
  mapped: MappedUpdate,
  helperId: string | null
): MappedUpdate =>
  helperId === null
    ? mapped
    : {
        events: mapped.events.map(event => ({ ...event, helperId }))
      }

const continuingId = (update: unknown): string | null => {
  const body = record(update)
  if (body === null) return null
  const snapshot = record(body['task_snapshot']) ?? record(body['taskSnapshot'])
  return (
    text(body['toolCallId']) ??
    text(body['tool_call_id']) ??
    text(snapshot?.['toolCallId']) ??
    text(snapshot?.['tool_call_id'])
  )
}

/** A background notice. It counts before the start and clears a Stop end. */
export const noteContinuing = (memory: Memory, update: unknown): void => {
  const id = continuingId(update)
  if (id === null) return
  delete memory.stopped[id]
  memory.continues[id] = true
}

/** Proof that arrives with no open turn still drops a Stop end for that id. */
export const rememberProof = (memory: Memory, update: unknown): void => {
  const body = record(update)
  if (body === null) return
  if (body['sessionUpdate'] === 'task_backgrounded') {
    noteContinuing(memory, body)
    return
  }
  releaseIfTicking(memory, body)
}

/**
 * A terminal update for a host tool Grok wrapped as `use_tool`. The socket
 * already shows that call, so the wrapper closes with an empty result.
 * A monitor tick is not this, even when its status says completed.
 */
export const finishHostedWrapper = (
  memory: Memory,
  update: Record<string, unknown>
): ToolEvent[] => {
  const toolCallId = text(update['toolCallId'])
  const wire = text(update['status'])
  if (
    toolCallId === null ||
    !terminalStatus(wire) ||
    monitorTick(update) ||
    memory.stopped[toolCallId] === true
  )
    return []
  const seen = memory.tools[toolCallId]
  if (seen === undefined) return []
  delete memory.tools[toolCallId]
  delete memory.continues[toolCallId]
  memory.stopped[toolCallId] = true
  const exitCode = exitCodeOf(update)
  const status = statusOf(wire ?? 'completed', exitCode)
  return [
    {
      type: 'tool.completed',
      turnId: seen.turnId,
      toolCallId,
      itemId: toolCallId,
      status,
      output: '',
      ...(seen.helperId === null ? {} : { helperId: seen.helperId }),
      ...(status === 'stopped' || exitCode === null ? {} : { exitCode })
    }
  ]
}

/** True when this update is the host tool's own result, not the use_tool prelude. */
export const hostCompletion = (update: Record<string, unknown>): boolean => {
  const raw = record(update['rawOutput'])
  if ((text(raw?.['type']) ?? '').toUpperCase() === 'MCP') return true
  const names = [
    text(update['title']),
    text(record(update['rawInput'])?.['tool_name']),
    text(record(update['rawInput'])?.['toolName'])
  ]
  const tool = text(raw?.['tool_name']) ?? text(raw?.['toolName'])
  const server = text(raw?.['server_name']) ?? text(raw?.['serverName'])
  if (tool !== null && server !== null) names.push(`${server}__${tool}`)
  return names.some(name => name?.includes('__') === true)
}

const fileNamesCall = (file: string, id: string): boolean =>
  file.endsWith(`/${id}.log`) || file.endsWith(`/monitor-${id}.log`)

const taskRecords = (value: unknown, depth = 0): Record<string, unknown>[] => {
  if (depth > 4) return []
  const body = record(value)
  if (body === null) return []
  const found: Record<string, unknown>[] = []
  const snap = record(body['task_snapshot']) ?? record(body['taskSnapshot'])
  if (snap !== null) found.push(snap)
  const params = record(body['params'])
  if (params !== null) found.push(...taskRecords(params, depth + 1))
  const update = record(body['update'])
  if (update !== null) found.push(...taskRecords(update, depth + 1))
  for (const key of ['tasks', 'background_tasks']) {
    const list = body[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const task = record(item)
      if (task !== null) found.push(task)
    }
  }
  return found
}

const taskOutcome = (
  task: Record<string, unknown>
): {
  status: 'completed' | 'failed' | 'stopped'
  exitCode: number | null
  output: string
} | null => {
  const status = (text(task['status']) ?? '').toLowerCase()
  if (status === 'running' || status === 'pending' || status === 'in_progress')
    return null
  const signal = text(task['signal'])
  const exitRaw = task['exit_code'] ?? task['exitCode']
  const exitCode =
    typeof exitRaw === 'number' && Number.isInteger(exitRaw) ? exitRaw : null
  const ended =
    text(task['ended_at']) !== null || text(task['endedAt']) !== null
  const terminal =
    status === 'completed' ||
    status === 'failed' ||
    status === 'error' ||
    status === 'killed' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'stopped' ||
    task['completed'] === true ||
    signal !== null ||
    exitCode !== null ||
    ended
  if (!terminal) return null
  if (status === 'cancelled' || status === 'canceled' || status === 'stopped')
    return { status: 'stopped', exitCode, output: text(task['output']) ?? '' }
  if (
    status === 'failed' ||
    status === 'error' ||
    status === 'killed' ||
    signal !== null ||
    (exitCode !== null && exitCode !== 0)
  )
    return { status: 'failed', exitCode, output: text(task['output']) ?? '' }
  return { status: 'completed', exitCode, output: text(task['output']) ?? '' }
}

/**
 * Ends an open call when Grok's task list says that call's output file
 * has finished. A still-running task is left open. The file name is the
 * link: `<id>.log` or `monitor-<id>.log`.
 */
export const finishBackgroundTasks = (
  memory: Memory,
  frame: unknown
): ToolEvent[] => {
  const events: ToolEvent[] = []
  for (const task of taskRecords(frame)) {
    const file = text(task['output_file']) ?? text(task['outputFile'])
    const outcome = taskOutcome(task)
    if (file === null || outcome === null) continue
    const toolCallId = Object.keys(memory.tools).find(id =>
      fileNamesCall(file, id)
    )
    if (toolCallId === undefined || memory.stopped[toolCallId] === true)
      continue
    const seen = memory.tools[toolCallId]
    if (seen === undefined) continue
    delete memory.tools[toolCallId]
    delete memory.continues[toolCallId]
    memory.stopped[toolCallId] = true
    events.push({
      type: 'tool.completed',
      turnId: seen.turnId,
      toolCallId,
      itemId: toolCallId,
      status: outcome.status,
      output: outcome.output,
      ...(seen.helperId === null ? {} : { helperId: seen.helperId }),
      ...(outcome.status === 'stopped' || outcome.exitCode === null
        ? {}
        : { exitCode: outcome.exitCode })
    })
  }
  return events
}

/**
 * One saved frame's missing ends: a host-tool completion of a `use_tool`
 * wrapper, and a finished background task named by its output file.
 */
export const finishRecordedFrame = (
  memory: Memory,
  frame: unknown
): ToolEvent[] => {
  const body = record(frame)
  const params = record(body?.['params'])
  const update = record(params?.['update']) ?? record(body?.['update'])
  const hosted =
    update?.['sessionUpdate'] === 'tool_call_update' && hostCompletion(update)
      ? finishHostedWrapper(memory, update)
      : []
  return [...hosted, ...finishBackgroundTasks(memory, frame)]
}

/** One stopped end for each foreground call still open on this turn. */
export const stopForegroundTools = (
  memory: Memory,
  turnId: string
): ToolEvent[] => {
  const events: ToolEvent[] = []
  for (const [toolCallId, seen] of Object.entries(memory.tools)) {
    const running = memory.continues[toolCallId] === true
    if (seen.turnId !== turnId || seen.helperId !== null || running) continue
    delete memory.tools[toolCallId]
    memory.stopped[toolCallId] = true
    events.push({
      type: 'tool.completed',
      turnId,
      toolCallId,
      itemId: toolCallId,
      status: 'stopped',
      output: seen.emitted,
      ...seen.body
    })
  }
  return events
}

/** Events for one Grok update. `null` when it is not a tool or a plan. */
export const mapUpdate = (
  update: unknown,
  turnId: string,
  sessionId: string,
  memory: Memory,
  helperId: string | null
): MappedUpdate | null => {
  const body = record(update)
  if (body === null) return null
  const plans = plansOf(body, turnId, sessionId, memory, helperId)
  if (plans !== null) return stampHelper(plans, helperId)
  const sessionUpdate = body['sessionUpdate']
  if (sessionUpdate === 'task_backgrounded') {
    noteContinuing(memory, body)
    return { events: [] }
  }
  if (sessionUpdate === 'tool_call')
    return stampHelper(
      toolCall(body, turnId, sessionId, memory, helperId),
      helperId
    )
  if (sessionUpdate === 'tool_call_update')
    return stampHelper(
      toolUpdate(body, turnId, sessionId, memory, helperId),
      helperId
    )
  return null
}
