import { createId } from '../../events/id.js'
import { PlanId } from '../../events/plan-id.js'
import {
  commandToolSubject,
  type ImageRef,
  type SessionEventInput
} from '../../events/schema.js'

type Tool = {
  type: string
  args?: Record<string, unknown>
  result?: { status: string; value?: Record<string, unknown>; error?: unknown }
}

const declaredHostToolName = (
  tool: Tool,
  hostNames: ReadonlySet<string>
): string | null =>
  tool.type === 'mcp' &&
  tool.args?.['providerIdentifier'] === 'custom-user-tools' &&
  typeof tool.args['toolName'] === 'string' &&
  hostNames.has(tool.args['toolName'])
    ? tool.args['toolName']
    : null

const hostToolFailed = (result: Tool['result']): boolean =>
  result?.status === 'error' || result?.value?.['isError'] === true

/** Image bytes as the SDK or the worker's JSON carries them, as base64. */
const base64Of = (data: unknown): string | null => {
  if (typeof data === 'string') return data.length === 0 ? null : data
  if (data === null || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  // Through the worker's JSON, a Buffer is `{ type: 'Buffer', data: [...] }`
  // and a plain Uint8Array an object keyed "0", "1", ... Both were seen live.
  const values = Array.isArray(data)
    ? data
    : record['type'] === 'Buffer' && Array.isArray(record['data'])
      ? record['data']
      : Object.keys(record).map((_key, index) => record[String(index)])
  if (
    values.length === 0 ||
    !values.every(
      value =>
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= 255
    )
  )
    return null
  return Buffer.from(values as number[]).toString('base64')
}

type McpResult = { output: string; images: ImageRef[] }

/**
 * An MCP result's text blocks joined, and its images. Null when the result
 * is not the content list the SDK builds, so the caller keeps it as JSON.
 */
const mcpResult = (result: Tool['result']): McpResult | null => {
  const value = result?.value
  if (value === undefined || value === null) return null
  const content = value['content']
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  const images: ImageRef[] = []
  for (const entry of content) {
    if (entry === null || typeof entry !== 'object') return null
    const record = entry as Record<string, unknown>
    const nested = record['text']
    if (
      nested !== null &&
      typeof nested === 'object' &&
      !Array.isArray(nested) &&
      typeof (nested as Record<string, unknown>)['text'] === 'string'
    ) {
      parts.push((nested as Record<string, unknown>)['text'] as string)
      continue
    }
    if (record['type'] === 'text' && typeof record['text'] === 'string') {
      parts.push(record['text'])
      continue
    }
    const image =
      record['type'] === 'image'
        ? record
        : record['image'] !== null && typeof record['image'] === 'object'
          ? (record['image'] as Record<string, unknown>)
          : null
    const data = image === null ? null : base64Of(image['data'])
    if (image === null || data === null) return null
    const mediaType = image['mimeType']
    images.push({
      data,
      ...(typeof mediaType === 'string' && mediaType.length > 0
        ? { mediaType }
        : {})
    })
  }
  return { output: parts.join(''), images }
}

export type ItemState = {
  next: number
  open: Map<string, { id: string; text: string; type: 'text' | 'reasoning' }>
  compactionAttemptId: string | null
  pendingTurnUsage?: NonNullable<Update['usage']>
  pendingTurnCost?: number
  reportedTurnModel?: string
}
export const itemState = (): ItemState => ({
  next: 0,
  open: new Map(),
  compactionAttemptId: null
})

const turnUsageEvent = (
  base: { sessionId: string; turnId: string },
  model: string,
  usage: Update['usage'] | undefined,
  cost?: number
): SessionEventInput => ({
  ...base,
  type: 'usage',
  model,
  tokens: {
    input: usage?.inputTokens ?? null,
    output: usage?.outputTokens ?? null,
    cachedRead: usage?.cacheReadTokens ?? null,
    cacheCreation: usage?.cacheWriteTokens ?? null,
    reasoning: usage?.reasoningTokens ?? null,
    total: usage === undefined ? null : usage.inputTokens + usage.outputTokens
  },
  cost: typeof cost === 'number' ? { usd: cost, source: 'vendor' } : null,
  context: { used: null, limit: null }
})

export const cursorTurnModel = (value: unknown): string | undefined => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined
  const fields = value as Record<string, unknown>
  const model = fields['model']
  const name =
    fields['modelId'] ??
    (typeof model === 'object' && model !== null
      ? (model as Record<string, unknown>)['id']
      : model)
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

export const flushPendingTurnUsage = (
  sessionId: string,
  turnId: string,
  model: string,
  state: ItemState
): SessionEventInput[] => {
  const usage = state.pendingTurnUsage
  const cost = state.pendingTurnCost
  if (usage === undefined && cost === undefined) return []
  delete state.pendingTurnUsage
  delete state.pendingTurnCost
  return [turnUsageEvent({ sessionId, turnId }, model, usage, cost)]
}
const stream = (
  state: ItemState,
  key: string,
  type: 'text' | 'reasoning',
  text: string
) => {
  const existing = state.open.get(`${key}:${type}`)
  if (existing !== undefined) {
    existing.text += text
    return existing.id
  }
  const item = { id: `${key}-${type}-${++state.next}`, text, type }
  state.open.set(`${key}:${type}`, item)
  return item.id
}
export type ActiveToolRecord = Record<string, { helperId: string | null }>

export const trackToolLifecycle = (
  active: ActiveToolRecord,
  finished: Set<string>,
  event: SessionEventInput
): void => {
  if (event.type === 'tool.started') {
    active[event.toolCallId] = {
      helperId:
        'helperId' in event && typeof event.helperId === 'string'
          ? event.helperId
          : null
    }
    return
  }
  if (event.type === 'tool.completed') {
    finished.add(event.toolCallId)
    delete active[event.toolCallId]
  }
}

/** Ends open tool calls when a turn stops without vendor completions. */
export const completeOpenTools = (
  sessionId: string,
  turnId: string,
  active: ActiveToolRecord,
  finished: Set<string>,
  outcome: 'stopped' | 'interrupted' | 'failed'
): Extract<SessionEventInput, { type: 'tool.completed' }>[] => {
  const events: Extract<SessionEventInput, { type: 'tool.completed' }>[] = []
  const status =
    outcome === 'stopped' || outcome === 'interrupted' ? 'stopped' : 'failed'
  for (const [toolCallId, tool] of Object.entries(active)) {
    if (finished.has(toolCallId)) continue
    finished.add(toolCallId)
    events.push({
      sessionId,
      turnId,
      type: 'tool.completed',
      itemId: toolCallId,
      toolCallId,
      output: '',
      status,
      ...(tool.helperId === null ? {} : { helperId: tool.helperId })
    })
  }
  for (const toolCallId of Object.keys(active)) delete active[toolCallId]
  return events
}

export const completeItems = (
  sessionId: string,
  turnId: string,
  state: ItemState,
  helperId?: string,
  type?: 'text' | 'reasoning'
): SessionEventInput[] => {
  const key = helperId ?? turnId
  const events: SessionEventInput[] = []
  for (const kind of ['reasoning', 'text'] as const) {
    if (type !== undefined && type !== kind) continue
    const item = state.open.get(`${key}:${kind}`)
    if (item === undefined) continue
    events.push({
      sessionId,
      turnId,
      ...(helperId ? { helperId } : {}),
      type: `${kind}.completed`,
      itemId: item.id,
      text: item.text
    })
    state.open.delete(`${key}:${kind}`)
  }
  return events
}
export type Update = {
  type: string
  /** Set by Hyper's worker on a summary it asked for with `summarize()`. */
  requested?: boolean
  /** The summary text of a requested summary, from the run's result. */
  summary?: string
  /** Set by Hyper's worker when a requested summary's run was stopped. */
  cancelled?: boolean
  /** A `user-message-appended`'s message, as the SDK gives it. */
  userMessage?: { text?: unknown }
  /** The SDK's own: the summary is a trimmed copy of the transcript. */
  fallback?: boolean
  text?: string
  callId?: string
  toolCall?: Tool
  content?: string
  event?: Record<string, unknown>
  taskUpdate?: Update
  failed?: boolean
  cost?: number | null
  usage?: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    reasoningTokens?: number
  }
}

export type MapCursorUpdateOptions = {
  compactionAttemptId?: () => string
  deferMainTurnUsageCost?: boolean
}

export const mapCursorUpdate = (
  sessionId: string,
  turnId: string,
  model: string,
  update: Update,
  hostNames: ReadonlySet<string> = new Set(),
  helperId?: string,
  state: ItemState = itemState(),
  options?: MapCursorUpdateOptions
): SessionEventInput[] => {
  const base = { sessionId, turnId, ...(helperId ? { helperId } : {}) }
  const key = helperId ?? turnId
  switch (update.type) {
    case 'text-delta':
      return [
        {
          ...base,
          type: 'text.delta',
          itemId: stream(state, key, 'text', update.text ?? ''),
          text: update.text ?? ''
        }
      ]
    case 'thinking-delta':
      return [
        {
          ...base,
          type: 'reasoning.delta',
          itemId: stream(state, key, 'reasoning', update.text ?? ''),
          text: update.text ?? ''
        }
      ]
    case 'thinking-completed':
      return completeItems(sessionId, turnId, state, helperId, 'reasoning')
    case 'step-completed':
      return completeItems(sessionId, turnId, state, helperId)
    case 'tool-call-started': {
      const tool = update.toolCall
      if (tool === undefined || !update['callId']) return []
      const hostName = declaredHostToolName(tool, hostNames)
      const kind =
        tool.type === 'shell'
          ? 'command'
          : ['write', 'edit', 'delete', 'applyAgentDiff'].includes(tool.type)
            ? 'file-change'
            : tool.type === 'webSearch'
              ? 'web-search'
              : tool.type === 'mcp'
                ? 'mcp'
                : 'other'
      const subject =
        typeof tool.args?.['path'] === 'string'
          ? tool.args['path']
          : typeof tool.args?.['command'] === 'string'
            ? commandToolSubject(tool.args['command'])
            : typeof tool.args?.['pattern'] === 'string'
              ? tool.args['pattern']
              : typeof tool.args?.['globPattern'] === 'string'
                ? tool.args['globPattern']
                : null
      return [
        ...completeItems(sessionId, turnId, state, helperId),
        {
          ...base,
          type: 'tool.started',
          itemId: update['callId'],
          toolCallId: update['callId'],
          name: hostName ?? tool.type,
          ...(subject ? { subject } : {}),
          ...(hostName === null
            ? { kind }
            : {
                kind: 'host' as const,
                nativeName: `custom-user-tools/${hostName}`
              }),
          input: JSON.stringify(
            hostName === null ? (tool.args ?? {}) : (tool.args?.['args'] ?? {})
          )
        },
        ...(tool.type === 'task'
          ? [
              {
                ...base,
                type: 'helper.started' as const,
                helperId: update['callId'],
                toolCallId: update['callId'],
                name: String(tool.args?.['description'] ?? 'Task')
              }
            ]
          : [])
      ]
    }
    case 'shell-tool-call-delta':
      return update['callId']
        ? [
            {
              ...base,
              type: 'tool.output',
              toolCallId: update['callId'],
              text: update['content'] ?? ''
            }
          ]
        : []
    case 'shell-output-delta': {
      const event = update.event
      return typeof event?.['callId'] === 'string' &&
        typeof event['content'] === 'string'
        ? [
            {
              ...base,
              type: 'tool.output',
              toolCallId: event['callId'],
              text: event['content']
            }
          ]
        : []
    }
    // The model still writing the call's arguments: no output yet, and it
    // can arrive before the call's own start.
    case 'partial-tool-call':
      return []
    case 'tool-call-completed': {
      const tool = update.toolCall
      if (tool === undefined || !update['callId']) return []
      const hostName = declaredHostToolName(tool, hostNames)
      const mcp = tool.type === 'mcp' ? mcpResult(tool.result) : null
      const value = tool.result?.value
      const path = tool.args?.['path'] ?? value?.['path']
      const subject =
        typeof path === 'string'
          ? path
          : typeof tool.args?.['command'] === 'string'
            ? commandToolSubject(tool.args['command'])
            : typeof tool.args?.['pattern'] === 'string'
              ? tool.args['pattern']
              : typeof tool.args?.['globPattern'] === 'string'
                ? tool.args['globPattern']
                : null
      const diff =
        typeof value?.['diffString'] === 'string'
          ? value['diffString']
          : typeof value?.['diff'] === 'string'
            ? value['diff']
            : null
      const changes =
        typeof path === 'string' &&
        ['edit', 'write', 'delete', 'applyAgentDiff'].includes(tool.type)
          ? [
              {
                path,
                kind: (tool.type === 'write'
                  ? 'add'
                  : tool.type === 'delete'
                    ? 'delete'
                    : 'update') as 'add' | 'delete' | 'update',
                ...(diff !== null ? { diff } : {}),
                ...(typeof value?.['linesAdded'] === 'number'
                  ? { additions: value['linesAdded'] }
                  : {}),
                ...(typeof value?.['linesRemoved'] === 'number'
                  ? { deletions: value['linesRemoved'] }
                  : {})
              }
            ]
          : []
      const plan =
        tool.type === 'createPlan' && typeof tool.args?.['plan'] === 'string'
          ? [
              {
                ...base,
                type: 'plan' as const,
                planId: PlanId.prose(sessionId, null, update['callId']),
                state: 'snapshot' as const,
                text: tool.args['plan']
              }
            ]
          : []
      const todos =
        tool.type === 'updateTodos' && Array.isArray(tool.args?.['todos'])
          ? [
              {
                ...base,
                type: 'plan' as const,
                planId: PlanId.todos(sessionId, null),
                state: 'snapshot' as const,
                steps: tool.args['todos'].map(
                  (todo: { content: string; status: string }) => ({
                    text: todo['content'],
                    status:
                      todo.status === 'completed'
                        ? ('completed' as const)
                        : todo.status === 'in_progress'
                          ? ('in_progress' as const)
                          : ('pending' as const)
                  })
                )
              }
            ]
          : []
      return [
        ...(tool.type === 'task'
          ? completeItems(sessionId, turnId, state, update['callId'])
          : []),
        {
          ...base,
          type: 'tool.completed',
          itemId: update['callId'],
          toolCallId: update['callId'],
          output: mcp?.output ?? JSON.stringify(tool.result ?? {}),
          ...(subject ? { subject } : {}),
          status:
            hostName === null
              ? tool.result?.status === 'error'
                ? 'failed'
                : 'completed'
              : hostToolFailed(tool.result)
                ? 'failed'
                : 'completed',
          ...(tool.type === 'shell' && typeof value?.['exitCode'] === 'number'
            ? { exitCode: value['exitCode'] }
            : {}),
          ...(changes.length ? { changes } : {}),
          ...(mcp?.images.length ? { images: mcp.images } : {}),
          // The SDK passes the saved file's path, not its bytes.
          ...(tool.type === 'generateImage' &&
          typeof value?.['filePath'] === 'string' &&
          value['filePath'].length > 0
            ? { images: [{ path: value['filePath'] }] }
            : {})
        },
        ...(tool.type === 'task'
          ? [
              {
                ...base,
                type: 'helper.completed' as const,
                helperId: update['callId'],
                outcome:
                  tool.result?.status === 'error'
                    ? ('failed' as const)
                    : ('completed' as const)
              }
            ]
          : []),
        ...plan,
        ...todos
      ]
    }
    case 'tool-call-delta':
      if (
        update['callId'] &&
        update.taskUpdate &&
        ['tool-call-started', 'tool-call-completed'].includes(
          update.taskUpdate.type
        )
      )
        return mapCursorUpdate(
          sessionId,
          turnId,
          model,
          update.taskUpdate,
          hostNames,
          update['callId'],
          state,
          options
        )
      return update['callId'] && update.taskUpdate
        ? mapCursorUpdate(
            sessionId,
            turnId,
            model,
            update.taskUpdate,
            hostNames,
            update['callId'],
            state,
            options
          )
        : []
    case 'turn-ended': {
      if (helperId === undefined) state.compactionAttemptId = null
      const usage = update.usage
      const cost = update.cost
      const reported = cursorTurnModel(update)
      const deferMain =
        options?.deferMainTurnUsageCost === true && helperId === undefined
      if (!deferMain) {
        if (usage === undefined && typeof cost !== 'number') return []
        return [
          turnUsageEvent(
            base,
            reported ?? model,
            usage,
            typeof cost === 'number' ? cost : undefined
          )
        ]
      }
      // A run can hold several Cursor turns (a steer the SDK delivers
      // inside the run), and each turn-ended carries its own turn's usage.
      if (usage !== undefined) {
        const held = state.pendingTurnUsage
        state.pendingTurnUsage =
          held === undefined
            ? usage
            : {
                inputTokens: held.inputTokens + usage.inputTokens,
                outputTokens: held.outputTokens + usage.outputTokens,
                cacheReadTokens: held.cacheReadTokens + usage.cacheReadTokens,
                cacheWriteTokens:
                  held.cacheWriteTokens + usage.cacheWriteTokens,
                ...(held.reasoningTokens === undefined &&
                usage.reasoningTokens === undefined
                  ? {}
                  : {
                      reasoningTokens:
                        (held.reasoningTokens ?? 0) +
                        (usage.reasoningTokens ?? 0)
                    })
              }
      }
      if (typeof cost === 'number') state.pendingTurnCost = cost
      if (reported !== undefined) state.reportedTurnModel = reported
      return []
    }
    case 'step-started':
    case 'model-call-completed':
    case 'tool-requests-listed':
    case 'token-delta':
    case 'user-message-appended':
      return []
    case 'summary':
      // Whether this text is the compacted conversation is not evidenced.
      return []
    case 'summary-started': {
      if (helperId !== undefined || state.compactionAttemptId !== null)
        return []
      state.compactionAttemptId = options?.compactionAttemptId?.() ?? createId()
      return [
        {
          ...base,
          type: 'compaction.started',
          attemptId: state.compactionAttemptId,
          turnId,
          // Cursor names a turn by its command.
          ...(update.requested === true
            ? { commandId: turnId, trigger: 'manual' as const }
            : {})
        }
      ]
    }
    case 'summary-completed': {
      if (helperId !== undefined || state.compactionAttemptId === null)
        return []
      const attemptId = state.compactionAttemptId
      state.compactionAttemptId = null
      return [
        {
          ...base,
          type: 'compaction.finished',
          attemptId,
          turnId,
          outcome:
            update.cancelled === true
              ? 'cancelled'
              : update.failed === true
                ? 'failed'
                : 'completed',
          message: null,
          ...(update.requested === true
            ? { commandId: turnId, trigger: 'manual' as const }
            : {}),
          ...(update.fallback === true ? { fallback: true as const } : {}),
          ...(typeof update.summary === 'string' &&
          update.summary.length > 0 &&
          update.failed !== true &&
          update.cancelled !== true
            ? { summary: update.summary }
            : {})
        }
      ]
    }
    default:
      return []
  }
}
