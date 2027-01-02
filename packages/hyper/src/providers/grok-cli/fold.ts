import type { JsonValue as EventJson } from '../../events/json.js'
import { jsonValueSchema } from '../../events/json.js'
import type { AskedQuestion } from '../../events/schema.js'
import type { Failure, JsonValue } from '../../events/values.js'
import { type DecoderState, decodeJsonLines } from '../../keeper/json-lines.js'
import {
  type MessageAnchor,
  opId,
  type RecordEntry,
  type RequestId,
  requestId,
  sourceKey
} from '../../keeper/record.js'
import type { FoldOutput, ProviderAgent } from '../contract.js'
import { confirmPrompt } from '../prompt-confirmation.js'
import { ToolSocket } from '../tool-socket.js'
import { GrokCatalog } from './catalog.js'
import { grokCommandList } from './commands.js'
import { GrokFailure } from './failure.js'
import { fixedAnswerFor, fixedChoices } from './fixed-answers.js'
import { grokGoal } from './goal.js'
import { permissionMode, vendorModel } from './launch.js'
import { type GrokTerminalError, grokRpcErrorSchema } from './rpc-error.js'
import type {
  Body,
  Cause,
  Compaction,
  Frame,
  HeldAnchor,
  HeldItem,
  Helper,
  OfferedChoice,
  SavedHeld,
  SavedHelper,
  SavedUsage,
  State,
  SteerTrack,
  TrustQuestion
} from './state.js'
import {
  bytes,
  choice,
  folderTrustChoice,
  record,
  rpcKey,
  stdio,
  text
} from './state.js'
import { mcpReadOutput } from './tool-ui.js'
import {
  finishBackgroundTasks,
  finishHostedWrapper,
  freshToolMemory,
  mapUpdate,
  noteContinuing,
  openTool,
  rememberProof,
  restoreToolMemory,
  saveToolMemory,
  stopForegroundTools
} from './tools.js'
import {
  addTurnUsage,
  type GrokTurnUsage,
  grokUsageEvents,
  parseTurnUsage,
  readContextUsed
} from './usage.js'
import {
  causeOf,
  endAtExit,
  freshWork,
  helperFinished,
  helperSpawned,
  noteToolCall,
  savedWork,
  scheduleCreated,
  scheduleDeleted,
  scheduleFired,
  taskBackgrounded,
  taskCompleted,
  type WorkEvent,
  workRequestOf,
  workResultOf
} from './work.js'

const emptyDecoder = (): DecoderState => ({ bytes: [], anchor: null })

const vendorMessage = (error: unknown): string => {
  const body = record(error)
  const direct = text(body?.['message'])
  if (direct !== null) return direct
  const nested = text(record(body?.['data'])?.['message'])
  return nested ?? 'Grok failed.'
}

const frameOf = (value: unknown): Frame | null => {
  const body = record(value)
  if (body === null) return null
  const frame: Frame = {}
  const id = body['id']
  if (typeof id === 'string' || typeof id === 'number') frame.id = id
  if (typeof body['method'] === 'string') frame.method = body['method']
  const params = record(body['params'])
  if (params !== null) frame.params = params
  if ('result' in body) frame.result = body['result']
  if ('error' in body && body['error'] !== undefined)
    frame.error = body['error']
  return frame
}

const commandIdOf = (id: string): string | null =>
  id.startsWith('command/') && id.endsWith('/0')
    ? id.slice('command/'.length, -'/0'.length)
    : null

/** Everything after the first `commands/`. The command id may contain slashes. */
const listCommandId = (id: unknown): string | null =>
  typeof id === 'string' && id.startsWith('commands/')
    ? id.slice('commands/'.length)
    : null

/** Everything after the first `fork/`. The command id may contain slashes. */
const forkCommandId = (id: unknown): string | null => {
  if (typeof id !== 'string' || !id.startsWith('fork/')) return null
  const commandId = id.slice('fork/'.length)
  if (commandId.length === 0) return null
  return commandId
}

/**
 * How many ended prompts the body remembers. A late update names one that
 * just ended, so older ones are bookkeeping, not something the user lost.
 */
const keptPrompts = 8

const trimPrompts = (prompts: Map<string, string>): Map<string, string> => {
  while (prompts.size > keptPrompts) {
    const oldest = prompts.keys().next().value
    if (oldest === undefined) break
    prompts.delete(oldest)
  }
  return prompts
}

const rememberPrompt = (state: State, prompt: string, turnId: string): void => {
  state.endedPrompts.delete(prompt)
  state.endedPrompts.set(prompt, turnId)
  trimPrompts(state.endedPrompts)
}

/**
 * Where the start frame sits in the record. The fields are joined with
 * hyphens because an attempt id has to be an identifier: a colon is dropped
 * when the log is read back.
 */
const compactionAttemptId = (anchor: MessageAnchor): string =>
  `compaction-${anchor.incarnation}-${anchor.seq}-${anchor.byteOffset}`

const compactionOf = (
  value: Compaction | null | undefined
): Compaction | null =>
  value === null || value === undefined || value.attemptId.length === 0
    ? null
    : {
        attemptId: value.attemptId,
        turnId:
          value.turnId !== null && value.turnId.length > 0 ? value.turnId : null
      }

export const grokHostRelay = (state: State): boolean => {
  if (state.tools.tools.length > 0) return state.socketRoot !== undefined
  if (state.socketRoot === undefined || state.tools.name === undefined)
    return false
  const listed = state.settings['publicMcpServers']
  return (
    !Array.isArray(listed) ||
    !listed.some(item => record(item)?.['name'] === state.tools.name)
  )
}

const mcpServers = (state: State, stamp?: string): JsonValue[] => {
  const listed = state.settings['publicMcpServers']
  const servers: JsonValue[] = []
  if (Array.isArray(listed)) {
    for (const item of listed) {
      const server = record(item)
      if (server === null) continue
      const name = text(server['name'])
      const command = text(server['command'])
      if (name === null || command === null) continue
      const args = Array.isArray(server['args'])
        ? server['args'].filter((arg): arg is string => typeof arg === 'string')
        : []
      const env = record(server['env'])
      servers.push({
        name,
        command,
        args,
        env: (env === null ? [] : Object.entries(env)).flatMap(
          ([key, value]) =>
            typeof value === 'string' ? [{ name: key, value }] : []
        )
      })
    }
  }
  const [hosted] = ToolSocket.server(
    {
      incarnation: state.incarnation,
      nodeBinary: state.nodeBinary,
      tools: state.tools,
      ...(state.socketRoot === undefined
        ? {}
        : { socketRoot: state.socketRoot })
    },
    undefined,
    undefined,
    { includeEmpty: grokHostRelay(state) }
  )
  if (hosted !== undefined && stamp !== undefined)
    hosted.env.push({ name: 'HYPER_HOST_TOOLS', value: stamp })
  return hosted === undefined ? servers : [...servers, hosted]
}

const socketSelection = (tools: State['tools']) =>
  structuredClone(tools) as NonNullable<State['socket']['selected']>

const rpcBytes = (id: string, method: string, params: unknown): Uint8Array =>
  bytes({ jsonrpc: '2.0', id, method, params })

const sendUpdate = (
  state: State,
  id: string,
  stamp: string | undefined,
  out: FoldOutput<Body>[]
): void => {
  if (state.sessionId === null) return
  out.push({
    type: 'send',
    actionId: id,
    connection: stdio,
    bytes: rpcBytes(id, '_x.ai/session/update_mcp_servers', {
      sessionId: state.sessionId,
      mcpServers: mcpServers(state, stamp)
    })
  })
}

const failChange = (
  state: State,
  out: FoldOutput<Body>[],
  failure: Failure
): void => {
  const pending = state.toolChange
  if (pending === null) return
  state.tools = pending.previous
  state.socket.selected = socketSelection(pending.previous)
  delete state.socket.pending
  state.toolChange = null
  out.push({
    type: 'host-tools-result',
    commandId: pending.id,
    tools: pending.tools,
    result: { kind: 'failed', failure }
  })
}

/** One timer. Its note is the only place a new session asks Grok to set the model. */
const MODEL_CONFIRM = 'confirm-model'

/**
 * The model `session/new` says this session is on. `models` is the field
 * the reply documents; the session detail repeats it.
 */
const reportedModel = (
  result: Record<string, unknown> | null
): string | null => {
  const listed = text(record(result?.['models'])?.['currentModelId'])
  if (listed !== null) return listed
  return text(
    record(record(result?.['_meta'])?.['x.ai/sessionDetail'])?.[
      'currentModelId'
    ]
  )
}

/** JSON-RPC method not found. Both session methods share this check. */
const methodNotFound = (error: unknown): boolean => {
  const body = record(error)
  if (body?.['code'] === -32601) return true
  const message = text(body?.['message'])
  return message?.toLowerCase().includes('method not found') ?? false
}

/**
 * Ask after the entries already on disk have been folded. Sending from the
 * session result itself is written into an old session that is still on
 * its first turn. A prompt already in that journal cancels the ask.
 * Continue never asks: that replay starts after the handshake.
 */
const armModelConfirm = (
  state: State,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  if (state.startup === 'continue' || state.modelConfirmSent) return
  const modelId = vendorModel(state.settings)
  if (modelId === null) return
  state.modelPending = modelId
  out.push({
    type: 'arm-timer',
    timerId: MODEL_CONFIRM,
    armedAt: anchor,
    afterMs: 0,
    note: bytes({ type: MODEL_CONFIRM })
  })
}

const releaseModelConfirm = (state: State, out: FoldOutput<Body>[]): void => {
  if (state.modelPending === null || state.modelConfirmSent) return
  state.modelPending = null
  out.push({ type: 'cancel-timer', timerId: MODEL_CONFIRM })
}

/** Send `session/set_model` once the session is idle. A busy turn waits. */
const sendModelConfirm = (
  state: State,
  out: FoldOutput<Body>[],
  cancelTimer: boolean
): void => {
  const modelId = state.modelPending
  if (
    modelId === null ||
    state.modelConfirmSent ||
    state.sessionId === null ||
    state.turn !== null
  )
    return
  if (cancelTimer) out.push({ type: 'cancel-timer', timerId: MODEL_CONFIRM })
  state.modelConfirmSent = true
  state.rpc[rpcKey('session/set_model')] = 'session/set_model'
  out.push({
    type: 'send',
    actionId: 'session/set_model',
    connection: stdio,
    bytes: rpcBytes('session/set_model', 'session/set_model', {
      sessionId: state.sessionId,
      modelId
    })
  })
}

const sessionParams = (state: State): Record<string, unknown> => {
  const meta: Record<string, unknown> = {}
  const rules = text(state.settings['appendSystemPrompt'])
  // Grok accepts `_meta.rules` only on session/new and keeps them with the session.
  if (state.startup === 'new' && rules !== null) meta['rules'] = rules
  meta['yoloMode'] =
    permissionMode(choice(state.settings, 'permission')) === 'bypassPermissions'
  return {
    cwd: state.folder,
    mcpServers: mcpServers(state),
    ...(state.startup === 'resume' && state.resumeId !== null
      ? { sessionId: state.resumeId }
      : {}),
    ...(Object.keys(meta).length === 0 ? {} : { _meta: meta })
  }
}

const event = (
  anchor: MessageAnchor,
  kind: string,
  body: { type: string; [field: string]: unknown },
  vendorId?: string,
  vendorItemId?: string
): FoldOutput<Body> => ({
  type: 'event',
  key: sourceKey({
    anchor,
    kind,
    ...(vendorId === undefined ? {} : { vendorId })
  }),
  ...(vendorItemId === undefined ? {} : { vendorItemId }),
  event: body
})

/**
 * Grok kept a different model and cannot be asked to change it. The
 * prompt still runs. The notice names both models so the session shows
 * which one is actually running.
 */
const reportUnconfirmedModel = (
  state: State,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const requested = vendorModel(state.settings)
  const running = state.modelReported
  if (requested === null || running === requested) return
  const message =
    running === null
      ? 'Grok did not report its current model'
      : `Grok is running ${running}. The requested model was ${requested}.`
  out.push(
    event(anchor, 'model-mismatch', {
      type: 'notice',
      message
    })
  )
}

const raw = (anchor: MessageAnchor, frame: unknown): FoldOutput<Body> => ({
  type: 'raw',
  key: sourceKey({ anchor, kind: 'raw' }),
  frame: frame as JsonValue
})

const updateOf = (frame: Frame): Record<string, unknown> | null => {
  if (
    frame.method !== 'session/update' &&
    frame.method !== '_x.ai/session/update' &&
    frame.method !== '_x.ai/session_notification'
  )
    return null
  return record(frame.params?.['update'])
}

const chunkText = (update: Record<string, unknown>): string => {
  const content = record(update['content'])
  return typeof content?.['text'] === 'string' ? content['text'] : ''
}

/** The answers and their text come from the answer command. */
const questionAnswered = (
  anchor: MessageAnchor,
  request: string,
  turnId: string | null
): FoldOutput<Body> =>
  event(
    anchor,
    'question.answered',
    {
      type: 'question.answered',
      questionId: request,
      ...(turnId === null ? {} : { turnId })
    },
    request
  )

/**
 * Grok's questions as asked questions: ids are positions, and Grok keys its
 * answers by the question text. Grok takes any string as an answer, so every
 * question takes typed text (seen live, 2026-12-24).
 */
const askedQuestions = (params: Record<string, unknown>): AskedQuestion[] => {
  const items = Array.isArray(params['questions']) ? params['questions'] : []
  const asked: AskedQuestion[] = []
  for (const [index, item] of items.entries()) {
    const question = record(item)
    if (question === null) continue
    const key = text(question['question']) ?? text(question['text'])
    if (key === null) continue
    const options: AskedQuestion['options'] = []
    const listed = Array.isArray(question['options']) ? question['options'] : []
    for (const option of listed) {
      if (typeof option === 'string') {
        if (option.length > 0) options.push({ label: option })
        continue
      }
      const body = record(option)
      const label = text(body?.['label']) ?? text(body?.['value'])
      if (label === null) continue
      const description = text(body?.['description'])
      options.push({ label, ...(description === null ? {} : { description }) })
    }
    asked.push({
      id: String(index + 1),
      text: key,
      options,
      multiSelect: question['multiSelect'] === true,
      allowsText: true
    })
  }
  return asked
}

/** Question texts by position (id - 1), so an answer's id finds its text. */
const textsByPosition = (questions: readonly AskedQuestion[]): string[] => {
  const length = Math.max(0, ...questions.map(question => Number(question.id)))
  const texts = Array.from({ length }, () => '')
  for (const question of questions)
    texts[Number(question.id) - 1] = question.text
  return texts
}

const note = (
  state: State,
  entry: RecordEntry,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  if (entry.kind !== 'note') return
  let body: unknown
  try {
    body = JSON.parse(Buffer.from(entry.bytes).toString())
  } catch {
    return
  }
  const parsed = record(body)
  if (parsed?.['type'] === MODEL_CONFIRM) {
    sendModelConfirm(state, out, false)
    return
  }
  const reason = parsed?.['reason']
  if (
    parsed?.['type'] === 'interrupt-intent' &&
    (reason === 'stop' || reason === 'follow-up')
  ) {
    if (state.turn !== null && state.turn.interruptReason !== 'stop')
      state.turn.interruptReason = reason
    return
  }
  // Keeper refused the compaction request's write: Grok never saw it.
  if (
    parsed?.['type'] === 'command-write-refused' &&
    typeof parsed['commandId'] === 'string' &&
    state.compactAsked?.commandId === parsed['commandId']
  ) {
    clearCompactMark(state, parsed['commandId'])
    return
  }
  const wrapped =
    parsed?.['type'] === 'command-note' ? record(parsed['note']) : null
  if (
    parsed !== null &&
    wrapped?.['type'] === 'compact-requested' &&
    typeof parsed['commandId'] === 'string'
  ) {
    state.compactCommands[parsed['commandId']] = true
    // The note comes before the request's bytes, so a second compact()
    // right behind it already finds this one unanswered.
    state.compactAsked = { commandId: parsed['commandId'], shown: false }
    return
  }
  if (
    parsed !== null &&
    wrapped?.['type'] === 'grok-host-tools' &&
    typeof parsed['commandId'] === 'string' &&
    wrapped['tools'] !== null &&
    typeof wrapped['tools'] === 'object'
  ) {
    const tools = structuredClone(wrapped['tools']) as State['tools']
    const id = parsed['commandId']
    if (state.toolChange !== null) return
    state.toolChange = { id, previous: structuredClone(state.tools), tools }
    state.tools = tools
    state.socket.selected = socketSelection(tools)
    state.socket.pending = state.toolChange.previous.tools.map(tool => ({
      ...tool
    }))
    const before = out.length
    sendUpdate(state, `tools/${id}`, tools.hash, out)
    if (out.length === before)
      failChange(state, out, {
        code: 'host-tools-rejected',
        message: 'Grok did not receive the tool change.'
      })
    return
  }
}

const updateMethods = new Set([
  'session/update',
  '_x.ai/session/update',
  '_x.ai/session_notification'
])

/**
 * Where a choice is kept. "Always allow" and "never allow" are written to
 * the project's permission.toml, so they are saved. A choice that names this
 * session is held in memory only. Anything else stays vendor, with Grok's
 * own option, so a guess is never stored as a grant.
 */
const optionChoice = (
  option: Record<string, unknown>
): OfferedChoice | null => {
  const id = text(option['optionId'])
  if (id === null) return null
  const kind = (text(option['kind']) ?? '').toLowerCase()
  const name = text(option['name'])
  const declines =
    kind.startsWith('reject') ||
    kind.startsWith('deny') ||
    (name !== null && /never allow/i.test(name))
  // Grok takes a note with its one-time reject: see `noteKey` in driver.ts.
  const base = {
    id,
    origin: 'request' as const,
    ...(declines
      ? {
          effect: 'decline' as const,
          ...(kind === 'reject_once' ? { takesNote: true as const } : {})
        }
      : { effect: 'approve' as const })
  }
  const sessionNamed = name !== null && /this session/i.test(name)
  if (sessionNamed || (kind.includes('session') && !kind.includes('once')))
    return { ...base, scope: 'session', remembers: name ?? 'this session' }
  const savedNamed =
    name !== null && /always allow|allow always|never allow/i.test(name)
  const savedKind = kind === 'allow_always' || kind === 'reject_always'
  if (savedNamed || (savedKind && name === null))
    return { ...base, scope: 'saved', remembers: name ?? kind }
  const onceKind =
    kind === 'allow_once' ||
    kind === 'reject_once' ||
    kind === 'deny_once' ||
    (kind.includes('once') &&
      !kind.includes('always') &&
      !kind.includes('session'))
  if (onceKind) return { ...base, scope: 'once' }
  return { ...base, scope: 'vendor', remembers: JSON.stringify(option) }
}

const approvalSubject = (
  params: Record<string, unknown>,
  method: string
): JsonValue => {
  const call = record(params['toolCall'])
  const rawInput = record(call?.['rawInput'])
  const command = text(rawInput?.['command'])
  if (command !== null && call?.['kind'] === 'execute') {
    const cwd = text(rawInput?.['cwd']) ?? text(call?.['cwd'])
    return {
      kind: 'command',
      command,
      ...(cwd === null ? {} : { cwd })
    }
  }
  const questions = Array.isArray(params['questions'])
    ? params['questions']
    : []
  const asked = record(questions[0])
  const title =
    text(asked?.['question']) ??
    text(asked?.['text']) ??
    text(call?.['title']) ??
    text(call?.['name']) ??
    text(params['title']) ??
    method
  return { kind: 'other', title }
}

const reactionPrefix = 'subagent-completed-'

/** The child a parent's later wake-up names, or null when this is not one. */
const reactionChild = (prompt: string | null): string | null => {
  if (prompt === null || !prompt.startsWith(reactionPrefix)) return null
  const child = prompt.slice(reactionPrefix.length)
  return child.length === 0 ? null : child
}

/** A session that is not the parent's, once that parent id is known. */
const helperFor = (state: State, session: string | null): Helper | null => {
  if (
    session === null ||
    state.sessionId === null ||
    session === state.sessionId
  )
    return null
  return state.helpers[session] ?? null
}

const heldAnchor = (anchor: MessageAnchor): HeldAnchor => ({
  incarnation: anchor.incarnation,
  connection: anchor.connection,
  dir: anchor.dir,
  seq: anchor.seq,
  byteOffset: anchor.byteOffset
})

const hold = (state: State, id: string, item: HeldItem): void => {
  state.held[id] = [...(state.held[id] ?? []), item]
}

/**
 * A frame whose session is neither the parent nor a helper we already
 * know. Its text must not become the main agent's.
 */
const unknownChild = (state: State, frame: Frame): string | null => {
  const session = text(frame.params?.['sessionId'])
  if (helperFor(state, session) !== null) return null
  if (
    state.sessionId === null ||
    session === null ||
    session === state.sessionId
  )
    return null
  return session
}

const finishHelperItem = (
  helper: Helper,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const item = helper.open
  if (item === null) return
  helper.open = null
  if (item.text.length === 0) return
  out.push({
    type: 'final',
    key: sourceKey({ anchor, kind: 'final', vendorId: item.id }),
    vendorItemId: item.id,
    event: {
      type: item.kind === 'text' ? 'text.completed' : 'reasoning.completed',
      itemId: item.id,
      text: item.text,
      ...(helper.turnId === null ? {} : { turnId: helper.turnId }),
      helperId: helper.id
    }
  })
}

const streamHelper = (
  helper: Helper,
  anchor: MessageAnchor,
  kind: string,
  chunk: string,
  out: FoldOutput<Body>[]
): void => {
  if (chunk.length === 0) return
  const itemKind = kind === 'agent_thought_chunk' ? 'reasoning' : 'text'
  if (helper.open !== null && helper.open.kind !== itemKind)
    finishHelperItem(helper, anchor, out)
  if (helper.open === null) {
    helper.items += 1
    helper.open = {
      kind: itemKind,
      id: `${helper.id}:${itemKind}:${helper.items}`,
      text: ''
    }
  }
  const item = helper.open
  item.text += chunk
  out.push(
    event(
      anchor,
      'delta',
      {
        type: itemKind === 'text' ? 'text.delta' : 'reasoning.delta',
        text: chunk,
        ...(helper.turnId === null ? {} : { turnId: helper.turnId }),
        itemId: item.id,
        helperId: helper.id
      },
      item.id,
      item.id
    )
  )
}

/**
 * A call already opened keeps the turn it started on. A new call uses
 * the turn this update belongs to.
 */
const toolRoute = (
  state: State,
  update: Record<string, unknown>,
  fallbackTurn: string | null,
  fallbackHelper: string | null
): { turnId: string | null; helperId: string | null } => {
  const id = text(update['toolCallId'])
  const known = id === null ? null : openTool(state.toolsSeen, id)
  if (known !== null) return known
  return { turnId: fallbackTurn, helperId: fallbackHelper }
}

const emitMapped = (
  events: { type: string; [field: string]: unknown }[],
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  for (const tool of events)
    out.push(
      event(
        anchor,
        tool.type,
        tool,
        typeof tool['toolCallId'] === 'string'
          ? tool['toolCallId']
          : typeof tool['planId'] === 'string'
            ? tool['planId']
            : undefined
      )
    )
}

/** True when the update was a tool or a plan, including one with no events. */
const mapTools = (
  state: State,
  update: Record<string, unknown>,
  turnId: string | null,
  helperId: string | null,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  closeParentText: boolean
): boolean => {
  if (turnId === null) {
    rememberProof(state.toolsSeen, update)
    return false
  }
  if (hostedUpdate(state, update, anchor, out)) return true
  const mapped = mapUpdate(
    update,
    turnId,
    state.hyperSessionId,
    state.toolsSeen,
    helperId
  )
  if (mapped === null) return false
  if (mapped.events.length > 0) {
    if (closeParentText) finishItem(state, anchor, out)
    emitMapped(mapped.events, anchor, out)
  }
  return true
}

const childFailure = (
  update: Record<string, unknown>
): { failed: boolean; words: string | null } => {
  const reason = text(update['stop_reason']) ?? text(update['stopReason'])
  const raw = update['error']
  const hasError = raw !== undefined && raw !== null
  if (!failureReason(reason) && !hasError) return { failed: false, words: null }
  const agent = text(update['agent_result']) ?? text(update['agentResult'])
  return {
    failed: true,
    words:
      typeof raw === 'string'
        ? (agent ?? GrokFailure.words(raw))
        : (GrokFailure.words(raw) ?? agent)
  }
}

const showHelper = (
  state: State,
  helper: Helper,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const kind =
    typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : ''
  if (kind === 'user_message_chunk') return
  if (kind === 'turn_completed') {
    finishHelperItem(helper, anchor, out)
    const vendor = parseTurnUsage(update['usage'] as EventJson | undefined)
    // When the parent waits, its turn_completed already includes every
    // helper that finished first. A waited run was input 91885 = the
    // parent's own 48011 plus 21941 and 21933, and modelCalls 6 = 2+2+2.
    // A helper that finishes after the parent's turn_completed is absent
    // from that total (48046, usageIsIncomplete, plus a later 22554).
    // Arrival order decides. Grok's numbers are not subtracted. A nested
    // helper has no recording that separates its tokens, so it stays raw.
    const stillWaiting =
      state.turn !== null &&
      state.turn.id === helper.turnId &&
      !state.turn.usageClosed
    // A helper that ends after its parent's turn is not in that turn's
    // total. Its usage waits for Grok's wake-up turn for it (or a turn of
    // its own), so the parent's usage is never replaced.
    if (!helper.nested && !stillWaiting && vendor !== null)
      helper.lateUsage =
        helper.lateUsage === null
          ? vendor
          : addTurnUsage(helper.lateUsage, vendor)
    const failure = childFailure(update)
    if (!failure.failed) return
    helper.failed = true
    const reason = text(update['stop_reason']) ?? text(update['stopReason'])
    const message = failure.words ?? resultFailureText(reason ?? 'error', null)
    helper.failureText = message
    out.push(
      event(anchor, 'error', {
        type: 'error',
        message,
        failure: GrokFailure.toFailure(update['error'] ?? update, {
          message,
          sessionId: state.hyperSessionId,
          ...(helper.turnId === null ? {} : { turnId: helper.turnId })
        }),
        retrying: false,
        ...(helper.turnId === null ? {} : { turnId: helper.turnId }),
        helperId: helper.id
      })
    )
    return
  }
  const route = toolRoute(state, update, helper.turnId, helper.id)
  if (mapTools(state, update, route.turnId, route.helperId, anchor, out, false))
    return
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk')
    streamHelper(helper, anchor, kind, chunkText(update), out)
}

/**
 * Wake-up text an older host saved on a helper, as one notice. Grok's
 * wake-ups are their own turns now, so nothing new is collected here.
 */
const flushReaction = (
  helper: Helper,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const message = helper.reaction
  if (message === null || message.length === 0 || helper.turnId === null) return
  helper.reaction = null
  out.push(
    event(
      anchor,
      'notice',
      { type: 'notice', message, turnId: helper.turnId },
      helper.id
    )
  )
}

const completedStatus = new Set(['completed', 'complete', 'success'])
const stoppedStatus = new Set(['stopped', 'cancelled', 'canceled'])

/** A Stop ended the turn this helper belongs to, before or after it ended. */
const stopCovers = (state: State, helper: Helper): boolean => {
  if (helper.userStop) return true
  const turn = state.turn
  return (
    turn !== null &&
    turn.id === helper.turnId &&
    turn.interruptReason === 'stop'
  )
}

const helperOutcome = (
  state: State,
  helper: Helper,
  status: string
): 'completed' | 'stopped' | 'failed' => {
  if (helper.failed) return 'failed'
  if (completedStatus.has(status)) return 'completed'
  if (stoppedStatus.has(status))
    return stopCovers(state, helper) ? 'stopped' : 'failed'
  return 'failed'
}

/** The turn `parent_prompt_id` names, or undefined when this fold has not seen it. */
const turnFromPrompt = (
  state: State,
  prompt: string | null
): string | null | undefined => {
  if (prompt === null) return undefined
  const turn = state.turn
  if (
    turn !== null &&
    (turn.vendorPromptId === prompt || turn.seenPrompts.has(prompt))
  )
    return turn.id
  const ended = state.endedPrompts.get(prompt)
  if (ended !== undefined) return ended
  const child = reactionChild(prompt)
  if (child !== null && state.helpers[child] !== undefined)
    return state.helpers[child].turnId
  return undefined
}

const closeHelperRequests = (
  state: State,
  helperId: string,
  out: FoldOutput<Body>[]
): void => {
  for (const [request, pending] of Object.entries(state.pending)) {
    if (pending.helperId !== helperId) continue
    delete state.pending[request]
    out.push({
      type: 'request-closed',
      request: request as RequestId,
      how: 'cancelled'
    })
  }
}

const onFinished = (
  state: State,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const child = text(update['child_session_id']) ?? text(update['subagent_id'])
  if (child === null) return
  const helper = state.helpers[child]
  if (helper === undefined) {
    hold(state, child, {
      kind: 'finish',
      anchor: heldAnchor(anchor),
      update: update as JsonValue
    })
    return
  }
  if (helper.settled) return
  finishHelperItem(helper, anchor, out)
  closeHelperRequests(state, child, out)
  helper.settled = true
  helper.wakes = update['will_wake'] === true
  out.push(
    event(
      anchor,
      'helper.completed',
      {
        type: 'helper.completed',
        helperId: child,
        ...(helper.turnId === null ? {} : { turnId: helper.turnId }),
        outcome: helperOutcome(state, helper, text(update['status']) ?? '')
      },
      child
    )
  )
  if (state.turn === null) releaseLateUsage(state, anchor, out, false)
}

/**
 * Late helper usage with no wake-up turn to go on: Grok said it will not
 * wake for that helper, or (`all`) the process ended first. Each gets a
 * turn of its own, `helper-usage-<child>`, that carries only its usage.
 */
const releaseLateUsage = (
  state: State,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  all: boolean
): void => {
  for (const helper of Object.values(state.helpers)) {
    const usage = helper.lateUsage
    if (usage === null || !helper.settled || (helper.wakes && !all)) continue
    helper.lateUsage = null
    const turnId = `helper-usage-${helper.id}`
    out.push(
      event(
        anchor,
        'turn.started',
        { type: 'turn.started', turnId, startedBy: { kind: 'vendor' } },
        turnId
      )
    )
    emitUsage(state, turnId, usage, null, anchor, out)
    out.push(
      event(
        anchor,
        'turn.completed',
        { type: 'turn.completed', turnId, outcome: 'completed' },
        turnId
      )
    )
  }
}

const framePrompt = (
  frame: Frame,
  update: Record<string, unknown> | null
): string | null =>
  update === null
    ? text(record(frame.params?.['_meta'])?.['promptId'])
    : promptIdOf(frame, update)

/** A helper's request is owned by that helper; the parent's by the open turn. */
const requestOwner = (
  state: State,
  frame: Frame,
  _update: Record<string, unknown> | null
): { turnId: string | null; helperId: string | null } => {
  const child = helperFor(state, text(frame.params?.['sessionId']))
  if (child !== null) return { turnId: null, helperId: child.id }
  // A request during Grok's wake-up after a helper belongs to that wake
  // turn, the open turn, like any parent request.
  return { turnId: state.turn?.id ?? null, helperId: null }
}

const parentSession = (state: State, session: string | null): boolean =>
  session !== null && state.sessionId !== null && session === state.sessionId

/** A steer still waiting belongs to the open turn, even with a new prompt id. */
const steerInFlight = (state: State): boolean =>
  Object.values(state.steers).some(
    steer => steer.outcome !== 'missed' && !steer.delivered
  )

/** Remember a prompt id seen while a sent prompt's turn is open. */
const noteSeen = (state: State, prompt: string | null): void => {
  const turn = state.turn
  if (turn === null || turn.vendor || prompt === null) return
  turn.seenPrompts.add(prompt)
}

const claimPrompt = (
  turn: NonNullable<State['turn']>,
  prompt: string
): void => {
  if (turn.vendorPromptId === null) turn.vendorPromptId = prompt
  turn.seenPrompts.add(prompt)
}

/**
 * A parent-session prompt Grok started, when no turn is open. The id is
 * whatever Grok used. A second notice for the same prompt does not open
 * another turn. A prompt that already ended is not adopted.
 */
const beginVendorTurn = (
  state: State,
  prompt: string | null,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): boolean => {
  if (!state.ownTurns || prompt === null || state.endedPrompts.has(prompt))
    return false
  const open = state.turn
  if (open !== null)
    return open.vendor && (open.id === prompt || open.seenPrompts.has(prompt))
  state.turn = {
    id: prompt,
    items: 0,
    open: null,
    interruptReason: null,
    cause: null,
    vendor: true,
    vendorPromptId: prompt,
    seenPrompts: new Set([prompt]),
    usageClosed: false,
    promptText:
      state.running === prompt && unechoed(prompt) ? state.runningText : null,
    promptShown: false
  }
  state.endedTurnId = null
  const cause = causeOf(
    state.work,
    prompt,
    state.running === prompt ? state.runningText : null
  )
  out.push(
    event(
      anchor,
      'turn.started',
      {
        type: 'turn.started',
        turnId: prompt,
        startedBy: {
          kind: 'vendor',
          ...(cause === undefined ? {} : { cause })
        }
      },
      prompt
    )
  )
  out.push({ type: 'turn-started', turnId: prompt })
  drain(state, prompt, out)
  return true
}

/**
 * A sent prompt's turn. `prompt` is the id Grok runs it under, when the
 * prompt was queued with one; its held frames drain before the reply.
 */
const openPromptTurn = (
  state: State,
  commandId: string,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  prompt: string | null = null
): void => {
  state.turn = {
    id: commandId,
    items: 0,
    open: null,
    interruptReason: null,
    cause: null,
    vendor: false,
    vendorPromptId: prompt,
    seenPrompts: new Set(prompt === null ? [] : [prompt]),
    usageClosed: false,
    promptText: null,
    promptShown: false
  }
  state.endedTurnId = null
  out.push(
    event(
      anchor,
      'turn.started',
      { type: 'turn.started', turnId: commandId },
      commandId
    )
  )
  out.push({ type: 'turn-started', turnId: commandId, commandId })
  if (prompt !== null && prompt !== commandId) drain(state, prompt, out)
  drain(state, commandId, out)
}

/** The queued prompt with this prompt id or command id, by its prompt id. */
const queuedPrompt = (state: State, owner: string): string | null => {
  if (state.queued.has(owner)) return owner
  for (const [prompt, sent] of state.queued)
    if (sent.commandId === owner) return prompt
  return null
}

/** A queued prompt Grok is running now opens as its command's turn. */
const openQueued = (
  state: State,
  prompt: string,
  out: FoldOutput<Body>[]
): void => {
  const sent = state.queued.get(prompt)
  if (sent === undefined || state.turn !== null) return
  state.queued.delete(prompt)
  openPromptTurn(
    state,
    sent.commandId,
    sent.anchor as MessageAnchor,
    out,
    prompt
  )
}

/**
 * Where a parent prompt's frame belongs. Giving an id an owner drains what
 * was held for it. A frame for a turn that is not open yet is held.
 */
const place = (
  state: State,
  prompt: string,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): 'show' | 'hold' | 'ignore' => {
  if (!state.ownTurns || state.endedPrompts.has(prompt)) return 'ignore'
  const turn = state.turn
  if (turn !== null && (turn.id === prompt || turn.seenPrompts.has(prompt))) {
    // A sent prompt Grok runs under its command id claims it, as below.
    if (!turn.vendor && turn.vendorPromptId === null) {
      turn.vendorPromptId = prompt
      noteSeen(state, prompt)
    }
    drain(state, prompt, out)
    return 'show'
  }
  // A prompt we queued is never another turn's: it waits for that turn to
  // end, then opens as its command's turn.
  if (state.queued.has(prompt)) {
    if (turn !== null) return 'hold'
    openQueued(state, prompt, out)
    return 'show'
  }
  if (turn === null && state.deferred === null) {
    // Opening can drain a completion and close the turn again. That
    // frame was shown. Holding it now would park the prompt forever.
    if (beginVendorTurn(state, prompt, anchor, out)) return 'show'
    return 'hold'
  }
  if (turn !== null && !turn.vendor) {
    if (turn.vendorPromptId === null) turn.vendorPromptId = prompt
    noteSeen(state, prompt)
    drain(state, prompt, out)
    return 'show'
  }
  if (turn !== null && turn.vendor && steerInFlight(state)) {
    claimPrompt(turn, prompt)
    drain(state, prompt, out)
    return 'show'
  }
  return 'hold'
}

/**
 * The queue says which prompt is running. With no session/prompt waiting
 * on a reply, a parent prompt is one Grok started. While a sent prompt's
 * turn is open, the work shows on that turn. A later prompt waits, then opens
 * as Grok's own turn. A child session's queue is ignored.
 */
const onQueue = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  value: unknown,
  replayFrom: { seq: number; byteOffset: number } | null,
  out: FoldOutput<Body>[]
): void => {
  if (!state.ownTurns) return
  if (!parentSession(state, text(frame.params?.['sessionId']))) return
  const prompt = text(frame.params?.['runningPromptId'])
  state.running = prompt
  state.runningText =
    prompt === null ? null : text(frame.params?.['runningText'])
  if (prompt === null || state.endedPrompts.has(prompt)) return
  const turn = state.turn
  if (
    turn !== null &&
    (turn.vendorPromptId === prompt || turn.seenPrompts.has(prompt))
  ) {
    if (
      turn.vendor &&
      turn.id === prompt &&
      !turn.promptShown &&
      unechoed(prompt)
    )
      turn.promptText ??= state.runningText
    if (!turn.vendor)
      confirmPrompt(out, anchor, turn.id, turn.id, value as JsonValue)
    drain(state, prompt, out)
    return
  }
  if (
    turn !== null &&
    !turn.vendor &&
    turn.vendorPromptId !== null &&
    !turn.seenPrompts.has(prompt)
  ) {
    holdFrame(state, prompt, anchor, value, replayFrom, false)
    return
  }
  if (place(state, prompt, anchor, out) === 'hold')
    holdFrame(state, prompt, anchor, value, replayFrom, false)
  else if (
    state.turn !== null &&
    !state.turn.vendor &&
    state.turn.vendorPromptId === prompt
  )
    confirmPrompt(out, anchor, state.turn.id, state.turn.id, value as JsonValue)
}

/** One owner, prompt id or command id. Published once, in arrival order. */
const holdFrame = (
  state: State,
  owner: string,
  anchor: MessageAnchor,
  value: unknown,
  replayFrom: { seq: number; byteOffset: number } | null,
  result: boolean
): void => {
  const item = {
    anchor: heldAnchor(anchor),
    value: value as JsonValue,
    replayFrom,
    ...(result ? { result: true as const } : {})
  }
  const held = state.early[owner]
  if (held === undefined) state.early[owner] = [item]
  else held.push(item)
}

/** A queue notice is parked here, so this prompt is not the open turn. */
const queuedApart = (state: State, prompt: string): boolean =>
  (state.early[prompt] ?? []).some(item => {
    const frame = frameOf(item.value)
    return frame?.method === '_x.ai/queue/changed'
  })

/**
 * Publish what was held for this owner, through the same classification
 * as a live frame. A prompt result keeps the replay boundary where it is.
 */
const drain = (state: State, owner: string, out: FoldOutput<Body>[]): void => {
  const ready = state.early[owner]
  if (ready === undefined) return
  delete state.early[owner]
  for (const item of ready) {
    const frame = frameOf(item.value)
    if (frame === null) continue
    const anchor = item.anchor as MessageAnchor
    if (item.result === true) {
      if (item.replayFrom === null) continue
      settled({
        state,
        frame,
        anchor,
        replayFrom: item.replayFrom,
        out,
        evidence: item.value,
        settleBoundary: false
      })
      continue
    }
    // These bytes are already behind the entry being folded, so they
    // must not move the replay boundary.
    present(state, frame, anchor, item.value, null, out)
  }
}

/** A parked queue notice opens its own turn once nothing else is open. */
const releaseParked = (state: State, out: FoldOutput<Body>[]): void => {
  if (state.turn !== null) return
  for (const owner of Object.keys(state.early)) {
    if (state.turn !== null) return
    if (state.deferred?.commandId === owner) continue
    // A queued prompt opens as its command's turn once Grok has said it
    // runs it, or once its reply is in.
    const prompt = queuedPrompt(state, owner)
    if (prompt !== null) {
      if (
        queuedApart(state, prompt) ||
        (state.early[owner] ?? []).some(item => item.result === true)
      )
        openQueued(state, prompt, out)
      continue
    }
    if (!queuedApart(state, owner)) continue
    const item = state.early[owner]?.[0]
    if (item === undefined) continue
    beginVendorTurn(state, owner, item.anchor as MessageAnchor, out)
  }
}

/** The prompt we sent while Grok's turn was open, once that turn has ended. */
const openDeferred = (state: State, out: FoldOutput<Body>[]): void => {
  const next = state.deferred
  if (next === null || state.turn !== null) return
  state.deferred = null
  openPromptTurn(state, next.commandId, next.anchor as MessageAnchor, out)
}

const emitCheckpoint = (
  state: State,
  turnId: string,
  replayFrom: { seq: number; byteOffset: number } | null,
  settleBoundary: boolean,
  out: FoldOutput<Body>[]
): void => {
  const helpers = savedHelpers(state)
  const tools = saveToolMemory(state.toolsSeen)
  const held = savedHeld(state)
  const helperWaiting = Object.values(state.pending).some(
    pending => pending.helperId !== undefined
  )
  const parked = Object.values(state.early).some(group => group.length > 0)
  // Unanswered set_model is part of not being ready. Leaving the boundary
  // here would drop that wait on reattach. A refusal stays in the replay
  // for the same reason: the saved body does not carry it. Parked frames
  // and an open tool change are not in the body, so the boundary waits.
  // So do prompts Grok has queued: replay rebuilds them from their writes.
  if (
    !settleBoundary ||
    replayFrom === null ||
    parked ||
    state.queued.size > 0 ||
    state.modelPending !== null ||
    state.modelError !== null ||
    state.toolChange !== null ||
    Object.keys(state.steers).length > 0 ||
    helperWaiting
  ) {
    out.push({ type: 'turn-ended', turnId, settled: false })
    return
  }
  state.socket.selected ??= socketSelection(state.tools)
  const trust = openTrustQuestion(state)
  const heldWork = savedWork(state.work)
  out.push({
    type: 'turn-ended',
    turnId,
    settled: true,
    body: {
      sessionId: state.sessionId,
      endedTurnId: turnId,
      ...(state.endedPrompts.size === 0
        ? {}
        : { endedPrompts: Object.fromEntries(state.endedPrompts) }),
      ...(state.compaction === null
        ? {}
        : { compaction: { ...state.compaction } }),
      ...(Object.keys(state.compactCommands).length === 0
        ? {}
        : { compactCommands: { ...state.compactCommands } }),
      ...(Object.keys(state.promptIndexes).length === 0
        ? {}
        : { promptIndexes: { ...state.promptIndexes } }),
      ...(trust === null ? {} : { folderTrust: structuredClone(trust) }),
      ...(heldWork === undefined ? {} : { work: heldWork }),
      ...(Object.keys(state.contextWindows).length === 0
        ? {}
        : { contextWindows: { ...state.contextWindows } }),
      ...(state.windowSelection === null
        ? {}
        : { windowSelection: state.windowSelection }),
      socket: structuredClone(state.socket),
      ...(helpers === undefined ? {} : { helpers }),
      ...(tools === null ? {} : { tools }),
      ...(held === undefined ? {} : { held }),
      ...(state.ownTurns ? { ownTurns: true as const } : {}),
      ...(state.liveTools ? {} : { liveTools: false as const })
    },
    replayFrom
  })
}

/**
 * Grok's own turn ends on its `turn_completed`. The outcome is the same
 * one a sent prompt's result uses. A prompt deferred during the turn
 * opens after it, and that end stays unsettled so the prompt bytes remain
 * in the replay.
 */
const endVendorTurn = (
  state: State,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  replayFrom: { seq: number; byteOffset: number } | null,
  out: FoldOutput<Body>[]
): void => {
  const turn = state.turn
  if (turn === null || !turn.vendor) return
  const turnId = turn.id
  showQueuedPrompt(state, anchor, out)
  finishItem(state, anchor, out)
  const own = parseTurnUsage(update['usage'] as EventJson | undefined)
  // A wake-up after a helper covers every helper that has ended since: one
  // that ends while the wake runs is read inside it, and gets no wake of its
  // own (seen live). Their late usage goes on this turn, each once.
  const wokeFor = reactionChild(turnId)
  let usage = own
  if (wokeFor !== null)
    for (const helper of Object.values(state.helpers)) {
      const late = helper.lateUsage
      if (late === null || !(helper.settled || helper.id === wokeFor)) continue
      helper.lateUsage = null
      usage = usage === null ? late : addTurnUsage(usage, late)
    }
  if (usage !== null) emitUsage(state, turnId, usage, null, anchor, out)
  // An older host kept a wake's own requests on its helper, marked `wake`.
  // That wake ends here, so they close here, as they did before.
  for (const [request, pending] of Object.entries(state.pending)) {
    if (pending.wake !== true || pending.helperId !== wokeFor) continue
    delete state.pending[request]
    out.push({
      type: 'request-closed',
      request: request as RequestId,
      how: 'cancelled'
    })
  }
  rememberCause(state, update)
  const stop = text(update['stop_reason']) ?? text(update['stopReason'])
  const cancelled =
    stop === 'cancelled' || stop === 'canceled' || stop === 'interrupted'
  if (cancelled)
    emitMapped(stopForegroundTools(state.toolsSeen, turnId), anchor, out)
  const cause = turn.cause
  if ((cause !== null && !cancelled) || failureReason(stop)) {
    const message =
      cause === null
        ? resultFailureText(stop ?? 'error', null)
        : (causeWords(cause) ?? 'Grok failed.')
    const failure = GrokFailure.toFailure(cause?.raw ?? update, {
      message,
      sessionId: state.hyperSessionId,
      turnId
    })
    out.push(
      event(anchor, 'turn.completed', {
        type: 'turn.completed',
        turnId,
        outcome: 'failed',
        error: failure.message,
        failure
      })
    )
  } else {
    out.push(
      event(anchor, 'turn.completed', {
        type: 'turn.completed',
        turnId,
        outcome: cancelled
          ? turn.interruptReason === 'stop'
            ? 'stopped'
            : 'interrupted'
          : 'completed'
      })
    )
  }
  out.push(...ToolSocket.endTurn(state.socket, turnId))
  if (turn.interruptReason === 'stop') {
    for (const helper of Object.values(state.helpers)) {
      if (helper.turnId === turn.id && !helper.settled) helper.userStop = true
    }
  }
  rememberPrompt(state, turnId, turnId)
  for (const id of turn.seenPrompts) {
    if (id !== turnId) rememberPrompt(state, id, turnId)
  }
  closeTurnRequests(state, turnId, out)
  releaseLateUsage(state, anchor, out, false)
  const deferredPrompt = state.deferred !== null
  state.endedTurnId = turnId
  state.turn = null
  releaseParked(state, out)
  openDeferred(state, out)
  if (state.turn === null) sendModelConfirm(state, out, true)
  const cursor = state.turn !== null || deferredPrompt ? null : replayFrom
  emitCheckpoint(state, turnId, cursor, cursor !== null, out)
}

/**
 * Spawn and finish are handled before a child session's other updates,
 * so a helper's own helper is not held forever. A request is opened only
 * after that ownership is known.
 */
const promptIndexesOf = (
  saved: Record<string, number> | undefined
): Record<string, number> => {
  const indexes: Record<string, number> = {}
  for (const [turnId, index] of Object.entries(saved ?? {}))
    if (Number.isSafeInteger(index) && index >= 0) indexes[turnId] = index
  return indexes
}

/**
 * Grok echoes a prompt when it starts, with its prompt number. The echo
 * names no prompt id, so it belongs to the prompt the queue says is
 * running. Before that prompt's turn opens, the echo is held for it with
 * that id written into its `_meta`, so it is placed like the prompt's other
 * frames. A prompt Grok started itself (`syntheticPrompt`) is that vendor
 * turn's user message, word for word, sent by Grok under its prompt id.
 */
const onEcho = (
  state: State,
  frame: Frame,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  replayFrom: { seq: number; byteOffset: number } | null,
  out: FoldOutput<Body>[]
): void => {
  const meta = record(frame.params?.['_meta'])
  const prompt = text(meta?.['promptId']) ?? state.running
  if (prompt === null || state.endedPrompts.has(prompt)) return
  const turn = state.turn
  const open =
    turn !== null &&
    (turn.id === prompt ||
      turn.vendorPromptId === prompt ||
      turn.seenPrompts.has(prompt))
  if (!open) {
    if (!state.ownTurns) return
    const params = frame.params ?? {}
    holdFrame(
      state,
      prompt,
      anchor,
      { ...frame, params: { ...params, _meta: { ...meta, promptId: prompt } } },
      replayFrom,
      false
    )
    return
  }
  const echo = record(update['_meta'])
  const index = echo?.['promptIndex']
  if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0)
    state.promptIndexes[turn.id] ??= index
  if (!turn.vendor || echo?.['syntheticPrompt'] !== true) return
  const content = record(update['content'])
  const words = typeof content?.['text'] === 'string' ? content['text'] : null
  if (words !== null) showVendorPrompt(turn, words, anchor, out)
}

/**
 * A turn Grok started has Grok's prompt as its user message, word for
 * word, sent by Grok under its prompt id. Once per turn.
 */
const showVendorPrompt = (
  turn: NonNullable<State['turn']>,
  words: string,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  if (!turn.vendor || turn.promptShown) return
  turn.promptShown = true
  turn.promptText = null
  out.push(
    event(
      anchor,
      'message.user',
      {
        type: 'message.user',
        turnId: turn.id,
        text: words,
        steer: false,
        sentBy: { kind: 'vendor', clientId: turn.id }
      },
      turn.id
    )
  )
}

/**
 * Grok echoes the prompts it starts, except a monitor's line
 * (`notifications-*`, seen in 1.0.116). For that kind only, the queue's
 * `runningText` stands in, shown before the turn's first content. For the
 * echoed kinds the queue's text is not the echo's (a helper's wake-up reads
 * differently), so it is never used there.
 */
const unechoed = (prompt: string): boolean =>
  prompt.startsWith('notifications-')

/** Updates that are the turn's own content, after which no echo comes. */
const contentKinds = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan'
])

const showQueuedPrompt = (
  state: State,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const turn = state.turn
  if (turn === null || turn.promptText === null) return
  showVendorPrompt(turn, turn.promptText, anchor, out)
}

const workMethods = new Set([
  '_x.ai/scheduled_task_created',
  '_x.ai/scheduled_task_fired',
  '_x.ai/scheduled_task_deleted',
  '_x.ai/task_completed',
  '_x.ai/monitor_event'
])

/** A work event on the record, keyed by its kind and work id. */
const emitWork = (
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  work: WorkEvent | readonly WorkEvent[] | null
): void => {
  for (const item of work === null ? [] : Array.isArray(work) ? work : [work]) {
    const workId = item.type === 'work.changed' ? item.work.workId : item.workId
    out.push(event(anchor, item.type, item, `${item.type}:${workId}`))
  }
}

/** The turn of the tool call a backgrounded task came from, else the open one. */
const toolTurn = (
  state: State,
  update: Record<string, unknown>
): string | null => {
  const call = text(update['tool_call_id'])
  const seen = call === null ? undefined : state.toolsSeen.tools[call]
  return seen?.turnId ?? state.turn?.id ?? null
}

/**
 * Grok's frames about held work in the parent session: schedules, task
 * ends, monitor lines and the tool calls that make work. Returns true when
 * the frame is nothing else (a scheduler or task-end notice).
 */
const onWorkFrame = (
  state: State,
  frame: Frame,
  update: Record<string, unknown>,
  kind: string,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): boolean => {
  if (kind === 'tool_call')
    noteToolCall(state.work, update, state.turn?.id ?? null)
  if (kind === 'monitor_event') return false
  // A session/load replays history frames; they report nothing new.
  const replay = record(frame.params?.['_meta'])?.['isReplay'] === true
  if (kind === 'task_completed') {
    // The same notice is the monitor's end. Held-work handling returns
    // before the tool fold, so the open call closes here.
    emitMapped(finishBackgroundTasks(state.toolsSeen, frame), anchor, out)
    if (!replay) emitWork(anchor, out, taskCompleted(state.work, update))
    return true
  }
  if (kind === 'scheduled_task_created') {
    if (!replay)
      emitWork(anchor, out, scheduleCreated(state.work, update, false))
    return true
  }
  if (kind === 'scheduled_task_fired') {
    if (!replay) {
      const at = record(frame.params?.['_meta'])?.['agentTimestampMs']
      emitWork(
        anchor,
        out,
        scheduleFired(
          state.work,
          update,
          typeof at === 'number' && Number.isSafeInteger(at) ? at : undefined
        )
      )
    }
    return true
  }
  if (kind === 'scheduled_task_deleted') {
    if (!replay) emitWork(anchor, out, scheduleDeleted(state.work, update))
    return true
  }
  return false
}

const present = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  value: unknown,
  replayFrom: { seq: number; byteOffset: number } | null,
  out: FoldOutput<Body>[]
): void => {
  const update = updateOf(frame)
  const kind =
    update === null || typeof update['sessionUpdate'] !== 'string'
      ? ''
      : update['sessionUpdate']
  const noticeSession = text(frame.params?.['sessionId'])
  if (frame.method === '_x.ai/models/update') noteWindows(state, frame.params)
  if (
    update !== null &&
    kind === 'model_changed' &&
    parentSession(state, noticeSession)
  )
    noteModelChanged(state, update)
  if (
    update !== null &&
    kind === 'goal_updated' &&
    parentSession(state, noticeSession)
  ) {
    const goal = grokGoal(update)
    if (goal === 'cleared')
      out.push(event(anchor, 'goal.cleared', { type: 'goal.cleared' }))
    else if (goal !== null)
      out.push(
        event(anchor, 'goal.updated', {
          type: 'goal.updated',
          turnId: state.turn?.id ?? null,
          goal
        })
      )
    return
  }
  // Grok sends its held-work notices under methods of their own.
  const workUpdate =
    update ??
    (frame.method !== undefined && workMethods.has(frame.method)
      ? record(frame.params?.['update'])
      : null)
  if (parentSession(state, noticeSession) && workUpdate !== null) {
    const workKind =
      typeof workUpdate['sessionUpdate'] === 'string'
        ? workUpdate['sessionUpdate']
        : ''
    if (onWorkFrame(state, frame, workUpdate, workKind, anchor, out)) return
  }
  if (update !== null && kind === 'subagent_spawned') {
    onSpawned(state, update, anchor, out, noticeSession)
    if (parentSession(state, noticeSession)) {
      const child =
        text(update['child_session_id']) ?? text(update['subagent_id'])
      const turnId =
        child === null ? null : (state.helpers[child]?.turnId ?? null)
      emitWork(anchor, out, helperSpawned(state.work, update, turnId))
    }
    return
  }
  if (update !== null && kind === 'subagent_finished') {
    onFinished(state, update, anchor, out)
    emitWork(anchor, out, helperFinished(state.work, update))
    return
  }
  if (frame.method === '_x.ai/queue/changed') {
    onQueue(state, frame, anchor, value, replayFrom, out)
    return
  }
  if (frame.method === '_x.ai/task_backgrounded') {
    const backgrounded = record(frame.params?.['update']) ?? frame.params
    noteContinuing(state.toolsSeen, backgrounded)
    if (parentSession(state, noticeSession) && backgrounded !== undefined)
      emitWork(
        anchor,
        out,
        taskBackgrounded(
          state.work,
          backgrounded,
          toolTurn(state, backgrounded)
        )
      )
    return
  }
  // A monitor's end is not a tool_call_update. It arrives after the turn,
  // as task_completed or a background_tasks notice, named by its output file.
  if (
    frame.method === '_x.ai/task_completed' ||
    kind === 'background_tasks' ||
    kind === 'task_completed'
  ) {
    emitMapped(finishBackgroundTasks(state.toolsSeen, value), anchor, out)
    return
  }
  const owner = requestOwner(state, frame, update)
  const child = helperFor(state, noticeSession)
  if (child !== null) {
    if (openRequest(state, frame, anchor, value, out, owner)) return
    if (update !== null) showHelper(state, child, update, anchor, out)
    return
  }
  if (update !== null && kind === 'user_message_chunk') {
    if (parentSession(state, noticeSession))
      onEcho(state, frame, update, anchor, replayFrom, out)
    return
  }
  // The turn's content or a request comes after its prompt. Grok's other
  // notices and updates (hooks, commands, config, titles) do not count.
  if (
    parentSession(state, noticeSession) &&
    (contentKinds.has(kind) ||
      (frame.id !== undefined && frame.method !== undefined))
  )
    showQueuedPrompt(state, anchor, out)
  const prompt =
    update === null ? framePrompt(frame, update) : promptIdOf(frame, update)
  const endedPrompt =
    prompt === null ? undefined : state.endedPrompts.get(prompt)
  const request =
    frame.method !== undefined &&
    frame.id !== undefined &&
    !updateMethods.has(frame.method)
  const turn = state.turn
  // A queue notice parked this prompt, so it is not the open turn.
  if (
    state.ownTurns &&
    prompt !== null &&
    endedPrompt === undefined &&
    queuedApart(state, prompt)
  ) {
    holdFrame(state, prompt, anchor, value, replayFrom, false)
    return
  }
  // An approval names its prompt. While another turn is open, that prompt
  // is not this turn, so the request waits for it.
  if (
    state.ownTurns &&
    request &&
    prompt !== null &&
    endedPrompt === undefined &&
    turn !== null &&
    turn.id !== prompt &&
    !turn.seenPrompts.has(prompt)
  ) {
    holdFrame(state, prompt, anchor, value, replayFrom, false)
    return
  }
  if (state.ownTurns && prompt !== null && endedPrompt === undefined) {
    const where = place(state, prompt, anchor, out)
    if (where === 'hold') {
      holdFrame(state, prompt, anchor, value, replayFrom, false)
      return
    }
  }
  if (
    openRequest(
      state,
      frame,
      anchor,
      value,
      out,
      requestOwner(state, frame, update)
    )
  )
    return
  if (update === null) return
  // The older reading leaves a prompt id with no open turn as raw.
  if (
    !state.ownTurns &&
    prompt !== null &&
    endedPrompt === undefined &&
    state.turn === null
  )
    return
  const current = state.turn
  const owns =
    current !== null &&
    current.vendor &&
    endedPrompt === undefined &&
    (prompt === null ||
      current.id === prompt ||
      current.seenPrompts.has(prompt))
  if (
    current !== null &&
    current.vendor &&
    endedPrompt === undefined &&
    prompt !== null &&
    !owns
  )
    return
  if (owns && kind === 'turn_completed') {
    endVendorTurn(state, update, anchor, replayFrom, out)
    return
  }
  showUpdate(state, update, anchor, out, endedPrompt)
}

const deliver = (
  state: State,
  item: HeldItem,
  out: FoldOutput<Body>[]
): void => {
  const anchor = item.anchor as MessageAnchor
  if (item.kind === 'finish') {
    const update = record(item.update)
    if (update !== null) onFinished(state, update, anchor, out)
    return
  }
  const frame = frameOf(item.value)
  if (frame === null) return
  present(state, frame, anchor, item.value, null, out)
}

const onSpawned = (
  state: State,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  noticeSession: string | null
): void => {
  const child = text(update['child_session_id']) ?? text(update['subagent_id'])
  if (child === null || state.helpers[child] !== undefined) return
  const name = text(update['description'])
  const starter = helperFor(state, noticeSession)
  const fromPrompt = turnFromPrompt(state, text(update['parent_prompt_id']))
  const turnId =
    starter !== null
      ? starter.turnId
      : fromPrompt !== undefined
        ? fromPrompt
        : (state.turn?.id ?? state.endedTurnId)
  state.helpers[child] = {
    id: child,
    turnId,
    name,
    items: 0,
    open: null,
    settled: false,
    failed: false,
    failureText: null,
    userStop: false,
    nested: starter !== null,
    reaction: null,
    lateUsage: null,
    wakes: false
  }
  out.push(
    event(
      anchor,
      'helper.started',
      {
        type: 'helper.started',
        helperId: child,
        ...(turnId === null ? {} : { turnId }),
        ...(name === null ? {} : { name })
      },
      child
    )
  )
  const waiting = state.held[child] ?? []
  delete state.held[child]
  for (const item of waiting) deliver(state, item, out)
}

const savedUsage = (usage: GrokTurnUsage): SavedUsage => ({
  tokens: {
    input: usage.tokens.input,
    cachedRead: usage.tokens.cachedRead,
    cacheCreation: usage.tokens.cacheCreation,
    output: usage.tokens.output,
    reasoning: usage.tokens.reasoning,
    total: usage.tokens.total
  },
  costUsd: usage.costUsd,
  clauses: [...usage.clauses],
  costUnreadable: usage.costUnreadable
})

const usageFrom = (saved: SavedUsage): GrokTurnUsage => ({
  tokens: { ...saved.tokens },
  costUsd: saved.costUsd,
  clauses: saved.clauses as GrokTurnUsage['clauses'],
  costUnreadable: saved.costUnreadable
})

const savedHelpers = (state: State): SavedHelper[] | undefined => {
  const helpers = Object.values(state.helpers).map(
    (helper): SavedHelper => ({
      id: helper.id,
      turnId: helper.turnId,
      ...(helper.name === null ? {} : { name: helper.name }),
      items: helper.items,
      ...(helper.open === null ? {} : { open: { ...helper.open } }),
      settled: helper.settled,
      failed: helper.failed,
      ...(helper.failureText === null
        ? {}
        : { failureText: helper.failureText }),
      ...(helper.userStop ? { userStop: true as const } : {}),
      ...(helper.nested ? { nested: true as const } : {}),
      ...(helper.reaction === null ? {} : { reaction: helper.reaction }),
      ...(helper.lateUsage === null
        ? {}
        : { lateUsage: savedUsage(helper.lateUsage) }),
      ...(helper.wakes ? { wakes: true as const } : {})
    })
  )
  return helpers.length === 0 ? undefined : helpers
}

const savedHeld = (state: State): SavedHeld[] | undefined => {
  const held = Object.entries(state.held).map(([id, items]) => ({
    id,
    items
  }))
  return held.length === 0 ? undefined : held
}

const helpersFrom = (
  saved: SavedHelper[] | undefined
): Record<string, Helper> => {
  const helpers: Record<string, Helper> = {}
  for (const item of saved ?? []) {
    helpers[item.id] = {
      id: item.id,
      turnId: item.turnId,
      name: item.name ?? null,
      items: item.items,
      open: item.open === undefined ? null : { ...item.open },
      settled: item.settled,
      failed: item.failed,
      failureText: item.failureText ?? null,
      userStop: item.userStop === true,
      nested: item.nested === true,
      reaction: item.reaction ?? null,
      lateUsage:
        item.lateUsage === undefined ? null : usageFrom(item.lateUsage),
      wakes: item.wakes === true
    }
  }
  return helpers
}

const heldFrom = (
  saved: SavedHeld[] | undefined
): Record<string, HeldItem[]> => {
  const held: Record<string, HeldItem[]> = {}
  for (const item of saved ?? []) held[item.id] = item.items
  return held
}

/**
 * Grok asks whether to trust the folder while a session opens, and carries
 * on untrusted without waiting. It belongs to the session, not a turn, so
 * it is a non-blocking approval with no turn. Grok's request lists no
 * choices; these are the two answers its protocol takes. Grok saves a
 * trust itself; a decline holds until the process ends.
 */
const openFolderTrust = (
  state: State,
  vendorId: string | number,
  params: Record<string, unknown>,
  anchor: MessageAnchor,
  value: unknown,
  out: FoldOutput<Body>[]
): void => {
  const folder =
    text(params['workspace']) ?? text(params['cwd']) ?? state.folder
  const gates = Array.isArray(params['configKinds'])
    ? params['configKinds'].filter(
        (kind): kind is string => typeof kind === 'string' && kind.length > 0
      )
    : []
  const request = requestId({
    incarnation: state.incarnation,
    connection: stdio,
    vendorRequestId: vendorId,
    firstSeen: anchor
  })
  const question: TrustQuestion = {
    request,
    vendorId,
    folder,
    gates,
    raw: value as JsonValue
  }
  out.push(reopenTrust(state, question))
}

/**
 * Holds Grok's folder-trust question as pending and gives its approval.
 * The same output opens it again from the saved body on a takeover: the
 * question isn't replayed once a turn's end settled past it.
 */
const reopenTrust = (
  state: State,
  question: TrustQuestion
): FoldOutput<Body> => {
  state.trustQuestion = question
  state.pending[question.request] = {
    vendorId: question.vendorId,
    turnId: null,
    folderTrust: true
  }
  return {
    type: 'request-opened',
    request: question.request as RequestId,
    what: {
      kind: 'approval',
      origin: { turnId: null, helperId: null, caller: null },
      subject: {
        type: 'approval.requested',
        blocking: false,
        subject: {
          kind: 'folder-trust',
          folder: question.folder,
          gates: question.gates
        },
        choices: [
          {
            id: folderTrustChoice.trust,
            origin: 'protocol',
            effect: 'approve',
            scope: 'saved',
            remembers: question.folder
          },
          {
            id: folderTrustChoice.decline,
            origin: 'protocol',
            effect: 'decline',
            scope: 'once'
          }
        ],
        request: question.raw
      }
    }
  }
}

/** The open folder-trust question, for the saved body. */
const openTrustQuestion = (state: State): TrustQuestion | null => {
  const question = state.trustQuestion
  return question !== null && state.pending[question.request] !== undefined
    ? question
    : null
}

const openRequest = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  value: unknown,
  out: FoldOutput<Body>[],
  owner: { turnId: string | null; helperId: string | null }
): boolean => {
  if (
    frame.method === undefined ||
    frame.id === undefined ||
    updateMethods.has(frame.method)
  )
    return false
  const vendorId = frame.id
  const params = frame.params ?? {}
  // A helper's request outlives the turn that started it. A null turn id
  // is the same shape Claude uses, so the turn ending does not close it.
  const turnId = owner.helperId === null ? owner.turnId : null
  const helperId = owner.helperId
  if (frame.method === '_x.ai/folder_trust/request') {
    openFolderTrust(state, vendorId, params, anchor, value, out)
    return true
  }
  if (frame.method === '_x.ai/ask_user_question') {
    const [first, ...rest] = askedQuestions(params)
    if (first !== undefined) {
      const questions: [AskedQuestion, ...AskedQuestion[]] = [first, ...rest]
      const request = requestId({
        incarnation: state.incarnation,
        connection: stdio,
        vendorRequestId: vendorId,
        firstSeen: anchor
      })
      state.pending[request] = {
        vendorId,
        turnId,
        ...(helperId === null ? {} : { helperId }),
        questions: textsByPosition(questions)
      }
      out.push({
        type: 'request-opened',
        request,
        what: {
          kind: 'question',
          origin: { turnId, helperId, caller: null },
          question: {
            type: 'question',
            questionId: request,
            questions,
            request: value as JsonValue
          }
        }
      })
      return true
    }
  }
  const request = requestId({
    incarnation: state.incarnation,
    connection: stdio,
    vendorRequestId: vendorId,
    firstSeen: anchor
  })
  const fixed = fixedAnswerFor(frame.method, params)
  const options = Array.isArray(params['options']) ? params['options'] : []
  const choices: JsonValue[] = []
  const seen = new Set<string>()
  if (fixed !== null)
    choices.push(...(fixedChoices(fixed, params) as JsonValue[]))
  for (const item of fixed === null ? options : []) {
    const option = record(item)
    if (option === null) continue
    const choice = optionChoice(option)
    if (choice === null || seen.has(choice.id)) continue
    seen.add(choice.id)
    choices.push(choice)
  }
  const call = record(params['toolCall'])
  const toolCallId = text(call?.['toolCallId']) ?? text(params['toolCallId'])
  const reason = text(params['reason'])
  state.pending[request] = {
    vendorId,
    turnId,
    ...(helperId === null ? {} : { helperId }),
    ...(fixed === null ? {} : { fixed })
  }
  out.push({
    type: 'request-opened',
    request,
    what: {
      kind: 'approval',
      origin: { turnId, helperId, caller: null },
      subject: {
        type: 'approval.requested',
        subject: approvalSubject(params, frame.method),
        choices,
        request: value as JsonValue,
        ...(toolCallId === null ? {} : { toolCallId }),
        ...(reason === null ? {} : { reason })
      }
    }
  })
  return true
}

const closeAnswered = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): boolean => {
  if (
    frame.method !== undefined ||
    frame.id === undefined ||
    !('result' in frame)
  )
    return false
  const matches = Object.entries(state.pending).filter(
    ([, pending]) => pending.vendorId === frame.id
  )
  if (matches.length === 0) return false
  for (const [request, pending] of matches) {
    // Answered or declined: the answer command says which.
    if (pending.questions !== undefined)
      out.push(questionAnswered(anchor, request, pending.turnId))
    delete state.pending[request]
    out.push({
      type: 'request-closed',
      request: request as RequestId,
      how: 'answered'
    })
  }
  return true
}

const closeTurnRequests = (
  state: State,
  turnId: string,
  out: FoldOutput<Body>[]
): void => {
  for (const [request, pending] of Object.entries(state.pending)) {
    // A helper can still be asking after the turn that started it has ended.
    if (pending.helperId !== undefined) continue
    if (pending.turnId !== turnId) continue
    delete state.pending[request]
    out.push({
      type: 'request-closed',
      request: request as RequestId,
      how: 'turn-ended'
    })
  }
}

/** Grok's interject reply is `{ result: { status: 'queued' } }`, or flat. */
const interjectQueued = (result: unknown): boolean => {
  const body = record(result)
  if (body === null) return false
  if (body['status'] === 'queued') return true
  const nested = record(body['result'])
  return nested?.['status'] === 'queued'
}

/**
 * The queued reply says Grok took it, including one that arrives after the
 * turn ended. A live interject sent just after `end_turn`, and another sent
 * while idle, were both queued and then used in the next turn.
 * The notice is when the text arrives.
 */
const acceptSteer = (steer: SteerTrack, out: FoldOutput<Body>[]): void => {
  if (steer.outcome !== 'pending') return
  steer.outcome = 'accepted'
  out.push({
    type: 'steer-result',
    commandId: steer.commandId,
    outcome: 'accepted'
  })
}

const deliverSteer = (steer: SteerTrack, out: FoldOutput<Body>[]): void => {
  if (steer.delivered || steer.outcome === 'missed') return
  steer.delivered = true
  out.push({ type: 'steer-delivered', commandId: steer.commandId })
}

/**
 * Drop a steer once it can no longer change. A missed one is never delivered.
 * The echo is the delivery. An accepted steer that has not been echoed yet
 * stays, so a late reply can still accept it.
 */
const releaseSettled = (state: State): void => {
  for (const [key, steer] of Object.entries(state.steers)) {
    if (steer.outcome === 'pending') continue
    if (steer.outcome === 'accepted' && !steer.delivered) continue
    delete state.steers[key]
  }
}

const onSteerReply = (
  state: State,
  frame: Frame,
  out: FoldOutput<Body>[]
): void => {
  if (frame.id === undefined) return
  const steer = state.steers[rpcKey(frame.id)]
  if (steer === undefined || steer.outcome !== 'pending') return
  // The prompt result does not settle this. A queued reply does, even
  // when it lands after the turn has ended. Grok still uses that text.
  // A reply after the notice, even an error, accepts it: the text was
  // already echoed, and leaving it pending would keep every later turn open.
  if (
    steer.delivered ||
    (frame.error === undefined && interjectQueued(frame.result))
  )
    acceptSteer(steer, out)
  else {
    const error = record(frame.error)
    out.push({
      type: 'steer-unknown',
      commandId: steer.commandId,
      failure: {
        code: 'steer-outcome-unknown',
        message:
          typeof error?.['message'] === 'string'
            ? error['message']
            : 'Grok did not confirm whether the steer was delivered.',
        raw: (frame.error ?? frame.result ?? null) as JsonValue
      }
    })
  }
  releaseSettled(state)
}

const onSteerNotice = (
  state: State,
  frame: Frame,
  out: FoldOutput<Body>[]
): void => {
  // The echoed id names the steer, so two steers with the same words stay
  // apart. A notice without a known id (an older Grok or record) is matched
  // by its words, as before.
  const id = text(frame.params?.['interjectionId'])
  const spoken = text(frame.params?.['text'])
  const open = Object.values(state.steers).filter(
    item => item.outcome !== 'missed' && !item.delivered
  )
  const steer =
    (id === null ? undefined : open.find(item => item.interjectionId === id)) ??
    (spoken === null ? undefined : open.find(item => item.text === spoken))
  if (steer !== undefined) deliverSteer(steer, out)
  releaseSettled(state)
}

const outbound = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  // The mark is in the record from the first byte. No mark means the
  // older reading, including a record that has not settled yet.
  if (frame.method === 'initialize')
    state.ownTurns = record(frame.params?.['_meta'])?.['hyperOwnTurns'] === true
  if (frame.method !== undefined && frame.id !== undefined)
    state.rpc[rpcKey(frame.id)] = frame.method
  if (frame.method === 'session/set_model' && frame.id === 'session/set_model')
    state.modelConfirmSent = true
  if (frame.method === 'session/prompt') releaseModelConfirm(state, out)
  if (frame.method === '_x.ai/interject' && frame.id !== undefined) {
    const commandId =
      typeof frame.id === 'string' ? commandIdOf(frame.id) : null
    const spoken = text(frame.params?.['text'])
    const interjectionId = text(frame.params?.['interjectionId'])
    if (commandId !== null && spoken !== null)
      state.steers[rpcKey(frame.id)] = {
        commandId,
        text: spoken,
        ...(interjectionId === null ? {} : { interjectionId }),
        outcome: 'pending',
        delivered: false
      }
  }
  if (closeAnswered(state, frame, anchor, out)) return
  // A work command: remember what it asked, to read Grok's answer.
  const asked = frame.method === undefined ? null : workRequestOf(frame.id)
  if (asked !== null) {
    state.work.requests[asked.commandId] = asked.request
    return
  }
  if (
    frame.method === '_x.ai/compact_conversation' &&
    typeof frame.id === 'string'
  ) {
    const commandId = commandIdOf(frame.id)
    if (commandId === null) return
    if (state.compactAsked?.commandId !== commandId)
      state.compactAsked = { commandId, shown: false }
    // Idle, the compaction is a turn of its own. During a turn it joins it.
    if (state.turn === null) openPromptTurn(state, commandId, anchor, out)
    return
  }
  if (frame.method !== 'session/prompt' || typeof frame.id !== 'string') return
  const commandId = commandIdOf(frame.id)
  if (commandId === null) return
  // Grok runs one prompt at a time and queues the rest under the prompt id
  // we chose. One written while a turn is open, or behind one still
  // queued, opens as its command's turn when Grok runs it.
  const chosen = text(record(frame.params?.['_meta'])?.['promptId'])
  if (
    chosen !== null &&
    state.ownTurns &&
    (state.turn !== null || state.queued.size > 0)
  ) {
    state.queued.set(chosen, { commandId, anchor: heldAnchor(anchor) })
    return
  }
  // A prompt with no id of ours: remember it while Grok's own turn is
  // open, and open it when that turn ends. During a sent prompt's turn it
  // is not remembered.
  if (state.turn?.vendor === true) {
    if (state.deferred === null)
      state.deferred = { commandId, anchor: heldAnchor(anchor) }
    return
  }
  if (state.turn !== null) return
  openPromptTurn(state, commandId, anchor, out)
  // A goal call's `/goal …` is taken once its turn opens; its goal comes as
  // `goal_updated`. (A consumer's own `/goal` message gets the same
  // answer, which nobody waits for.)
  const first = frame.params?.['prompt']
  const said =
    Array.isArray(first) && typeof first[0]?.text === 'string'
      ? first[0].text
      : null
  if (said !== null && /^\/goal(\s|$)/.test(said))
    out.push({
      type: 'goal-result',
      commandId,
      result: { goal: null, turnId: commandId }
    })
}

const inbound = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  replayFrom: { seq: number; byteOffset: number },
  value: unknown,
  out: FoldOutput<Body>[]
): void => {
  // The answer to a work command.
  const workAnswer = frame.method === undefined ? workRequestOf(frame.id) : null
  if (workAnswer !== null) {
    const request = state.work.requests[workAnswer.commandId]
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    if (request === undefined) return
    delete state.work.requests[workAnswer.commandId]
    out.push({
      type: 'work-result',
      commandId: workAnswer.commandId,
      result: workResultOf(state.work, state.sessionId, request, frame)
    })
    return
  }
  // The answer to a `list-commands` command: Grok's own list, as it stands now.
  const listId = frame.method === undefined ? listCommandId(frame.id) : null
  if (listId !== null) {
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    const list =
      frame.error === undefined
        ? grokCommandList((frame.result ?? null) as JsonValue)
        : null
    out.push({
      type: 'commands-result',
      commandId: listId,
      result:
        list ??
        ({
          refused: GrokFailure.refusal('grok-failed', frame.error, {
            sessionId: state.hyperSessionId
          })
        } as const)
    })
    return
  }
  // The answer to a `read-resource` or `call-tool` read.
  const mcpRead = mcpReadOutput(frame, state.hyperSessionId)
  if (mcpRead !== null) {
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    out.push(mcpRead)
    return
  }
  // A reply has no method. `fork/fork/create/<id>` is the host's real id.
  const forkId = frame.method === undefined ? forkCommandId(frame.id) : null
  if (forkId !== null) {
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    if (state.forkAnswers.has(forkId)) return
    state.forkAnswers.add(forkId)
    const created = record(frame.result)
    const child = text(created?.['newSessionId'])
    out.push({
      type: 'fork-result',
      commandId: forkId,
      result:
        frame.error !== undefined || child === null || child === state.sessionId
          ? {
              refused: GrokFailure.refusal('fork-failed', frame.error, {
                sessionId: state.hyperSessionId,
                ...(frame.error === undefined
                  ? { message: 'Grok did not create a fork.' }
                  : {})
              })
            }
          : { resume: { vendorSessionId: child } }
    })
    return
  }
  const method =
    frame.id === undefined ? undefined : state.rpc[rpcKey(frame.id)]
  if (method === 'initialize') {
    if (frame.error !== undefined) {
      out.push({
        type: 'problem',
        failure: GrokFailure.refusal('grok-failed', frame.error, {
          sessionId: state.hyperSessionId
        }),
        options: ['restart-agent']
      })
      return
    }
    const opening =
      state.startup === 'resume' ? 'session/resume' : 'session/new'
    out.push({
      type: 'send',
      actionId: 'session',
      connection: stdio,
      bytes: rpcBytes('session', opening, sessionParams(state))
    })
    return
  }
  if (
    method === 'session/new' ||
    method === 'session/resume' ||
    method === 'session/load'
  ) {
    opened(state, frame, method, anchor, out)
    return
  }
  if (method === 'session/prompt') {
    const commandId =
      typeof frame.id === 'string' ? commandIdOf(frame.id) : null
    const turn = state.turn
    const queued = commandId === null ? null : queuedPrompt(state, commandId)
    if (queued !== null && commandId !== null && turn?.id !== commandId) {
      const named = text(record(record(frame.result)?.['_meta'])?.['promptId'])
      // Grok ran it under an id of its own, so its turn read as Grok's.
      if (named !== null && named !== queued) {
        state.queued.delete(queued)
        return
      }
      // The reply comes after its turn's frames. It waits with them.
      if (turn !== null) {
        holdFrame(state, commandId, anchor, value, replayFrom, true)
        return
      }
      openQueued(state, queued, out)
      if (state.turn?.id !== commandId) return
    }
    // The reply names its command. Keep it until that turn is the open one.
    if (
      commandId !== null &&
      state.deferred?.commandId === commandId &&
      turn !== null &&
      turn.id !== commandId
    ) {
      holdFrame(state, commandId, anchor, value, replayFrom, true)
      return
    }
    if (turn?.vendor === true) return
    if (commandId !== null && turn !== null && turn.id !== commandId) return
    settled({ state, frame, anchor, replayFrom, out, evidence: value })
    return
  }
  if (method === 'session/set_model') {
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    const unknown = frame.error !== undefined && methodNotFound(frame.error)
    if (frame.error === undefined && state.modelPending !== null)
      state.modelReported = state.modelPending
    const refused =
      frame.error !== undefined && !unknown
        ? GrokFailure.refusal('grok-failed', frame.error, {
            sessionId: state.hyperSessionId
          })
        : null
    state.modelError = refused
    if (unknown) reportUnconfirmedModel(state, anchor, out)
    state.modelPending = null
    if (state.resumeAwaitingModel) {
      state.resumeAwaitingModel = false
      if (refused !== null)
        out.push({
          type: 'problem',
          failure: refused,
          options: ['restart-agent']
        })
      else out.push({ type: 'resume-status', status: 'confirmed' })
    }
    return
  }
  if (method === '_x.ai/session/update_mcp_servers') {
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    const ok = record(record(frame.result)?.['result'])?.['ok'] === true
    const pending = state.toolChange
    const commandId =
      typeof frame.id === 'string' && frame.id.startsWith('tools/')
        ? frame.id.slice('tools/'.length)
        : null
    if (pending === null || commandId === null || commandId !== pending.id)
      return
    if (!ok) {
      const reply = frame.error !== undefined ? frame.error : frame.result
      if (methodNotFound(reply)) state.liveTools = false
      failChange(
        state,
        out,
        GrokFailure.refusal('host-tools-rejected', reply, {
          ...(GrokFailure.words(reply) === null
            ? { message: 'Grok did not apply the tool change.' }
            : {})
        })
      )
      return
    }
    delete state.socket.pending
    state.toolChange = null
    out.push({
      type: 'host-tools-result',
      commandId,
      tools: pending.tools,
      result: { kind: 'applied' }
    })
    return
  }
  if (method === '_x.ai/compact_conversation') {
    if (frame.id !== undefined) delete state.rpc[rpcKey(frame.id)]
    onCompactReply(state, frame, anchor, replayFrom, out)
    return
  }
  if (method === '_x.ai/interject') {
    onSteerReply(state, frame, out)
    return
  }
  if (frame.method === '_x.ai/session/interjection') {
    const session = text(frame.params?.['sessionId'])
    const foreign =
      session !== null &&
      state.sessionId !== null &&
      session !== state.sessionId
    // A child's echo of the same words must not settle the sent steer.
    if (!foreign) {
      onSteerNotice(state, frame, out)
      return
    }
  }
  // A session we have not been told is a helper stays raw until its spawn.
  // Releasing it here would show the helper as the main agent.
  const unknown = unknownChild(state, frame)
  if (unknown !== null && frame.method !== undefined) {
    hold(state, unknown, {
      kind: 'frame',
      anchor: heldAnchor(anchor),
      value: value as JsonValue
    })
    return
  }
  present(state, frame, anchor, value, replayFrom, out)
}

const promptIdOf = (
  frame: Frame,
  update: Record<string, unknown>
): string | null =>
  text(record(frame.params?.['_meta'])?.['promptId']) ??
  text(record(update['_meta'])?.['promptId']) ??
  text(update['prompt_id']) ??
  text(update['promptId'])

/**
 * The window of the model this process runs: the one `model_changed`
 * selected, else the model list's `totalContextTokens` for that model.
 * Null when Grok gave neither.
 */
const contextLimit = (state: State): number | null => {
  if (state.windowSelection !== null) return state.windowSelection
  const model =
    state.modelReported ??
    vendorModel(state.settings) ??
    text(choice(state.settings, 'model'))
  return model === null ? null : (state.contextWindows[model] ?? null)
}

/** Remember the windows a model list names. A list without one changes nothing. */
const noteWindows = (state: State, value: unknown): void => {
  const list = GrokCatalog.readModelList(value)
  for (const model of list?.models ?? [])
    if (model.limit !== null && model.limit > 0)
      state.contextWindows[model.id] = model.limit
}

/** `model_changed` may name a window; a later one without it clears it. */
const noteModelChanged = (
  state: State,
  update: Record<string, unknown>
): void => {
  const selection = update['context_window_selection']
  state.windowSelection =
    typeof selection === 'number' &&
    Number.isSafeInteger(selection) &&
    selection > 0
      ? selection
      : null
}

const emitUsage = (
  state: State,
  turnId: string,
  vendor: GrokTurnUsage,
  contextUsed: number | null,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  helperId?: string
): void => {
  const model = text(choice(state.settings, 'model'))
  for (const item of grokUsageEvents({
    sessionId: state.hyperSessionId,
    promptId: turnId,
    model,
    // A helper may run on another model, so its window is not claimed.
    limit: helperId === undefined ? contextLimit(state) : null,
    vendor,
    contextUsed,
    ...(helperId === undefined ? {} : { helperId })
  })) {
    const { sessionId: _sessionId, ...body } = item
    out.push(event(anchor, item.type, body))
  }
}

const failureReason = (reason: string | null): boolean =>
  reason === 'error' || reason === 'refusal' || reason === 'max_tokens'

/**
 * The old mapper failed any stop reason other than `end_turn` or a
 * requested cancel. `max_tokens` is one of those failures. The sentence
 * is the one it showed when the result named no typed error.
 */
const resultFailureText = (
  reason: string,
  agentResult: string | null
): string => {
  const words =
    reason === 'max_tokens'
      ? `Grok hit the length limit (${reason}).`
      : reason === 'refusal'
        ? `Grok refused the turn (${reason}).`
        : `Grok failed the turn (${reason}).`
  return !agentResult?.trim() ? words : `${words} ${agentResult}`
}

/**
 * The prompt result can say the turn finished, or carry only "Internal
 * error", after an update already named the failure. Keep that cause.
 * A later failure replaces it when it says more: a specific kind where
 * the one held is `other`, or another `other` that has words when the
 * one held has none. A held specific kind is never replaced by `other`.
 * Two causes that both have words keep the first. A later update that
 * is not a failure leaves it in place.
 */
const causeWords = (cause: Cause): string | null =>
  typeof cause.error === 'string'
    ? (cause.agentResult ?? GrokFailure.words(cause.error))
    : (GrokFailure.words(cause.error) ?? cause.agentResult)

const rememberCause = (state: State, update: Record<string, unknown>): void => {
  const turn = state.turn
  if (turn === null) return
  const reason = text(update['stop_reason']) ?? text(update['stopReason'])
  const raw = update['error']
  if (!failureReason(reason) && (raw === undefined || raw === null)) return
  const agent = text(update['agent_result']) ?? text(update['agentResult'])
  const next: Cause = {
    error: raw ?? undefined,
    raw: raw ?? update,
    agentResult: agent?.trim() ? agent : null
  }
  const held = turn.cause
  const heldKind = held === null ? null : GrokFailure.toFailure(held.error).kind
  const nextKind = GrokFailure.toFailure(next.error).kind
  if (held !== null) {
    if (heldKind !== 'other' && nextKind === 'other') return
    if (
      (heldKind === 'other') === (nextKind === 'other') &&
      (causeWords(held) !== null || causeWords(next) === null)
    )
      return
  }
  turn.cause = next
}

const specificFailure = (
  error: GrokTerminalError | null | undefined
): boolean => {
  if (typeof error?.data === 'string') return true
  if (error?.data?.http_status !== undefined) return true
  const message = error?.data?.message?.trim()
  return (
    message !== undefined &&
    message.length > 0 &&
    message.toLowerCase() !== 'internal error'
  )
}

/** Holds usage until the prompt result, which carries context size. */
const rememberUsage = (
  state: State,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const vendor = parseTurnUsage(update['usage'] as EventJson | undefined)
  if (vendor === null) return
  if (state.turn !== null) {
    state.pendingUsage = vendor
    return
  }
  if (state.endedTurnId === null) return
  emitUsage(state, state.endedTurnId, vendor, null, anchor, out)
}

const compactionDetail = (update: Record<string, unknown>): string | null => {
  const direct =
    text(update['message']) ??
    text(update['reason']) ??
    text(update['error']) ??
    text(update['detail'])
  const trimmed = direct?.trim()
  if (trimmed !== undefined && trimmed.length > 0) return trimmed
  const content = chunkText(update).trim()
  if (content.length > 0) return content
  const plain = text(update['text'])?.trim()
  return plain !== undefined && plain.length > 0 ? plain : null
}

/**
 * A second start while one is open stays raw. The finish keeps the attempt
 * the start frame's anchor named. Grok sends no start for a compaction that
 * was asked for (`/compact`), only `auto_compact_completed`: that frame then
 * gives both the start and the finish. A cancel or failure with none open
 * stays raw.
 */
const showCompaction = (
  state: State,
  kind: string,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  // A compaction asked for idle runs as that command's own turn, so the
  // turn says who asked. One asked during a turn runs inside that turn, and
  // the unanswered request says who asked.
  const requested = (
    turnId: string | null
  ): { commandId?: string; trigger?: 'manual' } =>
    turnId !== null && state.compactCommands[turnId] === true
      ? { commandId: turnId, trigger: 'manual' as const }
      : state.compactAsked !== null && !state.compactAsked.shown
        ? {
            commandId: state.compactAsked.commandId,
            trigger: 'manual' as const
          }
        : {}
  if (
    kind === 'auto_compact_started' ||
    (state.compaction === null && kind === 'auto_compact_completed')
  ) {
    if (state.compaction !== null) return
    const attemptId = compactionAttemptId(anchor)
    const turnId = state.turn?.id ?? null
    state.compaction = { attemptId, turnId }
    out.push(
      event(anchor, 'compaction.started', {
        type: 'compaction.started',
        attemptId,
        turnId,
        ...requested(turnId)
      })
    )
    if (kind === 'auto_compact_started') return
  }
  const open = state.compaction
  if (open === null) return
  state.compaction = null
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? value
      : undefined
  const tokensBefore = count(update['tokens_before'])
  const tokensAfter = count(update['tokens_after'])
  const durationMs = count(update['elapsed_ms'])
  const asked = requested(open.turnId)
  if (asked.commandId !== undefined)
    delete state.compactCommands[asked.commandId]
  if (
    asked.commandId !== undefined &&
    state.compactAsked?.commandId === asked.commandId
  )
    state.compactAsked.shown = true
  const outcome =
    kind === 'auto_compact_cancelled'
      ? 'cancelled'
      : kind === 'auto_compact_failed'
        ? 'failed'
        : 'completed'
  out.push(
    event(anchor, 'compaction.finished', {
      type: 'compaction.finished',
      attemptId: open.attemptId,
      turnId: open.turnId,
      outcome,
      message: outcome === 'failed' ? compactionDetail(update) : null,
      ...asked,
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
      ...(tokensAfter === undefined ? {} : { tokensAfter }),
      ...(durationMs === undefined ? {} : { durationMs })
    })
  )
}

/** The unanswered compaction request named `commandId` is over. */
const clearCompactMark = (state: State, commandId: string): void => {
  if (state.compactAsked?.commandId !== commandId) return
  state.compactAsked = null
  delete state.compactCommands[commandId]
}

/**
 * Grok's answer to `_x.ai/compact_conversation` ends the request: `{}` after
 * `auto_compact_completed`, or an error. A failure, or an answer with no
 * compaction shown (`unreported`), still gives the command its
 * `compaction.finished`.
 * Idle, the command's own turn ends here.
 */
const onCompactReply = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  replayFrom: { seq: number; byteOffset: number },
  out: FoldOutput<Body>[]
): void => {
  const asked = state.compactAsked
  const commandId = typeof frame.id === 'string' ? commandIdOf(frame.id) : null
  if (asked === null || commandId !== asked.commandId) return
  const failed = frame.error !== undefined
  const words = failed
    ? (GrokFailure.words(frame.error) ?? 'Grok did not compact.')
    : null
  if (!asked.shown) {
    const turnId = state.turn?.id ?? null
    const attemptId = compactionAttemptId(anchor)
    const by = { commandId, trigger: 'manual' as const }
    out.push(
      event(anchor, 'compaction.started', {
        type: 'compaction.started',
        attemptId,
        turnId,
        ...by
      })
    )
    out.push(
      event(anchor, 'compaction.finished', {
        type: 'compaction.finished',
        attemptId,
        turnId,
        outcome: failed ? 'failed' : 'completed',
        message: words,
        ...(failed ? {} : { unreported: true as const }),
        ...by
      })
    )
    state.compaction = null
  }
  state.compactAsked = null
  delete state.compactCommands[commandId]
  const turn = state.turn
  if (turn === null || turn.vendor || turn.id !== commandId) return
  finishItem(state, anchor, out)
  const failure =
    words === null
      ? null
      : GrokFailure.toFailure(frame.error, {
          message: words,
          sessionId: state.hyperSessionId,
          turnId: commandId
        })
  out.push(
    event(
      anchor,
      'turn.completed',
      failure === null
        ? { type: 'turn.completed', turnId: commandId, outcome: 'completed' }
        : {
            type: 'turn.completed',
            turnId: commandId,
            outcome: 'failed',
            error: failure.message,
            failure
          }
    )
  )
  out.push(...ToolSocket.endTurn(state.socket, commandId))
  rememberPrompt(state, commandId, commandId)
  closeTurnRequests(state, commandId, out)
  const deferredPrompt = state.deferred !== null
  state.endedTurnId = commandId
  state.turn = null
  releaseParked(state, out)
  openDeferred(state, out)
  const cursor = state.turn !== null || deferredPrompt ? null : replayFrom
  emitCheckpoint(state, commandId, cursor, cursor !== null, out)
}

/**
 * Grok's words about its hooks. `hook_annotation` is a sentence with Grok's
 * own kind (`load_errors`). `hooks_changed` has no sentence: its message is
 * the load errors, one per line, and `errors` is that full list every time.
 * An omitted or empty list is clean, so `message` is the update name
 * `hooks_changed` and `errors` is `[]`. `vendorKind` is Grok's kind, or its
 * update name when it gave none. The notice has no `kind`, so an older
 * Hyper still reads it and shows its message.
 */
const showHooks = (
  state: State,
  kind: 'hook_annotation' | 'hooks_changed',
  update: Record<string, unknown>,
  turnId: string | null,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const listed = update['load_errors']
  const errors = Array.isArray(listed)
    ? listed.filter((error): error is string => typeof error === 'string')
    : []
  const joined = text(errors.join('\n'))
  const message =
    kind === 'hooks_changed'
      ? (joined ?? kind)
      : (text(update['message']) ?? joined)
  if (message === null) return
  const vendorKind = text(update['kind']) ?? kind
  const noticeTurn = turnId ?? state.endedTurnId
  out.push(
    event(
      anchor,
      'notice',
      {
        type: 'notice',
        message,
        vendorKind,
        ...(kind === 'hooks_changed' || errors.length > 0 ? { errors } : {}),
        ...(noticeTurn === null ? {} : { turnId: noticeTurn })
      },
      kind
    )
  )
}

const showUpdate = (
  state: State,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[],
  endedPrompt?: string
): void => {
  const kind =
    typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : ''
  if (
    kind === 'auto_compact_started' ||
    kind === 'auto_compact_completed' ||
    kind === 'auto_compact_cancelled' ||
    kind === 'auto_compact_failed'
  ) {
    showCompaction(state, kind, update, anchor, out)
    return
  }
  if (kind === 'turn_completed') {
    if (endedPrompt === undefined) {
      if (state.turn !== null) state.turn.usageClosed = true
      rememberUsage(state, update, anchor, out)
      rememberCause(state, update)
    } else {
      const usage = parseTurnUsage(update['usage'] as EventJson | undefined)
      if (usage !== null)
        emitUsage(state, endedPrompt, usage, null, anchor, out)
    }
    return
  }
  const turnId = endedPrompt ?? state.turn?.id
  const route = toolRoute(state, update, turnId ?? null, null)
  if (
    mapTools(
      state,
      update,
      route.turnId,
      route.helperId,
      anchor,
      out,
      endedPrompt === undefined && route.helperId === null
    )
  )
    return
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    if (endedPrompt === undefined && state.turn !== null) {
      stream(state, anchor, kind, chunkText(update), out)
      return
    }
    const chunk = chunkText(update)
    if (chunk.length === 0) return
    const lateTurn = endedPrompt ?? state.endedTurnId
    out.push(
      event(anchor, 'notice', {
        type: 'notice',
        message: chunk,
        ...(lateTurn === null ? {} : { turnId: lateTurn })
      })
    )
    return
  }
  if (kind === 'hook_annotation' || kind === 'hooks_changed') {
    showHooks(state, kind, update, turnId ?? null, anchor, out)
    return
  }
  const message =
    text(update['summary']) ??
    text(update['session_summary']) ??
    text(update['message'])
  if (message === null) return
  const noticeTurn = turnId ?? state.endedTurnId
  out.push(
    event(
      anchor,
      'notice',
      {
        type: 'notice',
        message,
        ...(kind === 'last_turn_summary'
          ? { kind: 'turn-summary' as const }
          : kind === 'session_summary_generated'
            ? { kind: 'conversation-summary' as const }
            : {}),
        ...(noticeTurn === null ? {} : { turnId: noticeTurn })
      },
      kind
    )
  )
}

const finishItem = (
  state: State,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  const turn = state.turn
  const item = turn?.open
  if (turn === null || item === null || item === undefined) return
  turn.open = null
  if (item.text.length === 0) return
  out.push({
    type: 'final',
    key: sourceKey({ anchor, kind: 'final', vendorId: item.id }),
    vendorItemId: item.id,
    event: {
      type: item.kind === 'text' ? 'text.completed' : 'reasoning.completed',
      itemId: item.id,
      text: item.text,
      turnId: turn.id
    }
  })
}

const opened = (
  state: State,
  frame: Frame,
  method: string,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): void => {
  if (frame.error !== undefined) {
    if (
      state.startup === 'resume' &&
      GrokFailure.missing(method, frame.error)
    ) {
      out.push({
        type: 'resume-status',
        status: 'missing',
        failure: GrokFailure.refusal('resume-target-missing', frame.error, {
          method,
          sessionId: state.hyperSessionId
        })
      })
      return
    }
    out.push({
      type: 'problem',
      failure: GrokFailure.refusal('grok-failed', frame.error, {
        sessionId: state.hyperSessionId
      }),
      options: ['restart-agent']
    })
    return
  }
  const result = record(frame.result)
  const id =
    text(result?.['sessionId']) ??
    text(record(result?.['_meta'])?.['sessionId'])
  if (id === null) {
    out.push({
      type: 'problem',
      failure: GrokFailure.refusal('grok-failed', frame.result, {
        kind: 'provider-unavailable',
        message: 'Grok opened a session without an id.',
        sessionId: state.hyperSessionId
      }),
      options: ['restart-agent']
    })
    return
  }
  if (state.startup === 'resume' && id !== state.resumeId) {
    out.push({
      type: 'problem',
      failure: GrokFailure.refusal('grok-failed', frame.result, {
        kind: 'provider-unavailable',
        message: 'Grok resumed a different session.',
        sessionId: state.hyperSessionId
      }),
      options: ['restart-agent']
    })
    return
  }
  state.sessionId = id
  out.push({ type: 'vendor-session', resume: { vendorSessionId: id } })
  // `--model` shows on initialize, then session/new selects Grok's default.
  // set_model is what puts another known model back, and what rejects an
  // unknown one. Skip it when this reply already names the requested model.
  // Resume uses the same fields, so a session left on the default moves
  // at the next start that opens it. Confirm that resume only after
  // set_model has answered. A refusal does not confirm it.
  state.modelReported = reportedModel(result)
  noteWindows(state, result)
  const requested = vendorModel(state.settings)
  const needsModel = requested !== null && state.modelReported !== requested
  if (state.startup === 'resume') {
    if (needsModel) state.resumeAwaitingModel = true
    else out.push({ type: 'resume-status', status: 'confirmed' })
  }
  if (needsModel) armModelConfirm(state, anchor, out)
}

const stream = (
  state: State,
  anchor: MessageAnchor,
  kind: string,
  chunk: string,
  out: FoldOutput<Body>[]
): boolean => {
  if (chunk.length === 0) return false
  const turn = state.turn
  if (turn === null) return false
  const itemKind = kind === 'agent_thought_chunk' ? 'reasoning' : 'text'
  if (turn.open !== null && turn.open.kind !== itemKind)
    finishItem(state, anchor, out)
  if (turn.open === null) {
    turn.items += 1
    turn.open = {
      kind: itemKind,
      id: `${turn.id}:${itemKind}:${turn.items}`,
      text: ''
    }
  }
  const item = turn.open
  item.text += chunk
  out.push(
    event(
      anchor,
      'delta',
      {
        type: itemKind === 'text' ? 'text.delta' : 'reasoning.delta',
        text: chunk,
        turnId: turn.id,
        itemId: item.id
      },
      item.id,
      item.id
    )
  )
  return true
}

const settled = ({
  state,
  frame,
  anchor,
  replayFrom,
  out,
  evidence,
  settleBoundary = true
}: {
  state: State
  frame: Frame
  anchor: MessageAnchor
  replayFrom: { seq: number; byteOffset: number }
  out: FoldOutput<Body>[]
  evidence: unknown
  settleBoundary?: boolean
}): void => {
  const turn = state.turn
  const turnId =
    turn?.id ?? (typeof frame.id === 'string' ? commandIdOf(frame.id) : null)
  if (turnId === null || turn === null) return
  const fromResult = text(record(record(frame.result)?.['_meta'])?.['promptId'])
  const prompts = new Set(turn.seenPrompts)
  if (fromResult !== null) prompts.add(fromResult)
  else if (turn.vendorPromptId !== null) prompts.add(turn.vendorPromptId)
  for (const id of prompts) {
    if (id !== fromResult) rememberPrompt(state, id, turn.id)
  }
  if (fromResult !== null) rememberPrompt(state, fromResult, turn.id)
  // A pending interject stays pending. Its reply decides, even if that
  // reply lands after this result. If the agent dies first, delivery is unknown.
  finishItem(state, anchor, out)
  closeTurnRequests(state, turnId, out)
  if (state.pendingUsage !== null) {
    emitUsage(
      state,
      turnId,
      state.pendingUsage,
      readContextUsed(
        record(record(frame.result)?.['_meta'])?.['totalTokens'] as
          | EventJson
          | undefined
      ),
      anchor,
      out
    )
    state.pendingUsage = null
  }
  const stop = text(record(frame.result)?.['stopReason'])
  if (frame.error === undefined && stop !== null && !turn.vendor) {
    const raw = jsonValueSchema.safeParse(evidence)
    if (raw.success) confirmPrompt(out, anchor, turnId, turnId, raw.data)
  }
  const cancelled =
    stop === 'cancelled' || stop === 'canceled' || stop === 'interrupted'
  if (cancelled)
    emitMapped(stopForegroundTools(state.toolsSeen, turnId), anchor, out)
  const parsed = grokRpcErrorSchema.safeParse(frame.error)
  const rpcError =
    frame.error !== undefined && parsed.success ? parsed.data : undefined
  const cause = turn.cause
  if (
    (cause !== null && !cancelled) ||
    frame.error !== undefined ||
    failureReason(stop)
  ) {
    const held =
      cause !== null && !cancelled && !specificFailure(rpcError) ? cause : null
    const fallback = record(frame.result)
    const agent =
      text(fallback?.['agentResult']) ?? text(fallback?.['agent_result'])
    const evidence = held?.raw ?? frame.error ?? frame.result
    const message =
      held === null
        ? frame.error === undefined
          ? resultFailureText(stop ?? 'error', agent)
          : (GrokFailure.words(frame.error) ?? vendorMessage(frame.error))
        : (causeWords(held) ??
          (frame.error === undefined
            ? 'Grok failed.'
            : vendorMessage(frame.error)))
    const failure = GrokFailure.toFailure(evidence, {
      message,
      sessionId: state.hyperSessionId,
      turnId
    })
    out.push(
      event(anchor, 'turn.completed', {
        type: 'turn.completed',
        turnId,
        outcome: 'failed',
        error: failure.message,
        failure
      })
    )
  } else {
    out.push(
      event(anchor, 'turn.completed', {
        type: 'turn.completed',
        turnId,
        outcome: cancelled
          ? turn.interruptReason === 'stop'
            ? 'stopped'
            : 'interrupted'
          : 'completed'
      })
    )
  }
  out.push(...ToolSocket.endTurn(state.socket, turnId))
  if (turn.interruptReason === 'stop') {
    for (const helper of Object.values(state.helpers)) {
      if (helper.turnId === turn.id && !helper.settled) helper.userStop = true
    }
  }
  // A steer still here was not both taken and echoed. Leave the turn
  // unsettled so a replaced host replays from the earlier boundary and
  // rebuilds rpc and steers. The next prompt result, with the map empty,
  // settles as usual. An open helper request has to be replayed too.
  releaseLateUsage(state, anchor, out, false)
  // An older host compacted with the prompt `/compact` after the same note:
  // no compaction reply comes, so the command's own turn ending clears it.
  clearCompactMark(state, turnId)
  emitCheckpoint(state, turnId, replayFrom, settleBoundary, out)
  state.endedTurnId = turnId
  state.turn = null
  releaseParked(state, out)
}

/**
 * A Grok copy of a host-tool call. The socket already published the tool
 * events. Remember the id: the completion frame often drops the qualified name.
 */
const hostedUpdate = (
  state: State,
  update: Record<string, unknown>,
  anchor: MessageAnchor,
  out: FoldOutput<Body>[]
): boolean => {
  const id = text(update['toolCallId'])
  const known = id !== null && state.hosted[id] === true
  if (!known) {
    const names = qualifiedNames(update)
    const sets = [state.tools, state.toolChange?.previous]
    const owned = names.some(name =>
      sets.some(set => set !== undefined && ToolSocket.ownsTool(set, name))
    )
    if (!owned) return false
    if (id !== null) state.hosted[id] = true
  }
  // The use_tool prelude already opened this id. Close that wrapper once
  // the host tool's own update says the call finished. The socket shows
  // the call itself.
  emitMapped(finishHostedWrapper(state.toolsSeen, update), anchor, out)
  return true
}

const qualifiedNames = (update: Record<string, unknown>): string[] => {
  const names: string[] = []
  const meta = record(record(update['_meta'])?.['x.ai/tool'])
  const push = (value: unknown) => {
    const name = text(value)
    if (name !== null && !names.includes(name)) names.push(name)
  }
  push(meta?.['name'])
  push(update['title'])
  const rawInput = record(update['rawInput'])
  push(rawInput?.['tool_name'])
  push(rawInput?.['toolName'])
  const rawOutput = record(update['rawOutput'])
  const tool = text(rawOutput?.['tool_name']) ?? text(rawOutput?.['toolName'])
  const server =
    text(rawOutput?.['server_name']) ?? text(rawOutput?.['serverName'])
  if (tool !== null && server !== null) push(`${server}__${tool}`)
  else push(tool)
  return names
}

export const createFold = (options: {
  clientName: string
}): ProviderAgent<State, Body>['fold'] => ({
  initial(input) {
    const state: State = {
      startup: input.mode,
      folder: input.folder,
      settings: input.settings,
      hyperSessionId: input.sessionId,
      sessionId: input.mode === 'continue' ? input.body.sessionId : null,
      modelPending: null,
      modelReported: null,
      modelError: null,
      modelConfirmSent: false,
      resumeAwaitingModel: false,
      ownTurns:
        input.mode === 'continue'
          ? input.body.ownTurns === true
          : input.mode !== 'fork',
      endedTurnId: input.mode === 'continue' ? input.body.endedTurnId : null,
      // A restart (resume) is a new Grok process: its helpers are gone, but
      // its schedules come back armed.
      work:
        input.mode === 'continue'
          ? freshWork(input.body.work)
          : input.mode === 'resume'
            ? freshWork({
                schedules: input.body?.work?.schedules ?? {},
                fireHelpers: input.body?.work?.fireHelpers ?? {}
              })
            : freshWork(),
      endedPrompts: trimPrompts(
        new Map(
          Object.entries(
            input.mode === 'continue' || input.mode === 'resume'
              ? (input.body?.endedPrompts ?? {})
              : {}
          )
        )
      ),
      promptIndexes: promptIndexesOf(
        input.mode === 'continue' || input.mode === 'resume'
          ? input.body?.promptIndexes
          : undefined
      ),
      running: null,
      runningText: null,
      trustQuestion: null,
      contextWindows:
        input.mode === 'continue' ? { ...input.body.contextWindows } : {},
      windowSelection:
        input.mode === 'continue' ? (input.body.windowSelection ?? null) : null,
      resumeId: input.mode === 'resume' ? input.resume.vendorSessionId : null,
      incarnation: input.incarnation,
      nodeBinary: input.nodeBinary,
      socketRoot: input.socketRoot,
      tools:
        input.mode === 'continue' && input.body.socket?.selected !== undefined
          ? structuredClone(input.body.socket.selected)
          : input.tools,
      toolChange: null,
      liveTools:
        input.mode === 'continue' ? input.body.liveTools !== false : true,
      hosted: {},
      socket:
        input.mode === 'continue'
          ? (input.body.socket ?? ToolSocket.initial())
          : ToolSocket.initial(),
      turn: null,
      pendingUsage: null,
      compactCommands:
        input.mode === 'continue' ? { ...input.body?.compactCommands } : {},
      compactAsked: null,
      compaction: compactionOf(
        input.mode === 'continue' ? input.body?.compaction : null
      ),
      rpc: {},
      forkAnswers: new Set(),
      toolsSeen:
        input.mode === 'continue'
          ? restoreToolMemory(input.body.tools)
          : freshToolMemory(),
      helpers: input.mode === 'continue' ? helpersFrom(input.body.helpers) : {},
      held: input.mode === 'continue' ? heldFrom(input.body.held) : {},
      pending: {},
      steers: {},
      deferred: null,
      queued: new Map(),
      early: {},
      decoders: { in: emptyDecoder(), out: emptyDecoder() }
    }
    if (input.mode === 'continue')
      return {
        state,
        // A takeover: Grok still holds its folder-trust question open.
        out:
          input.body.folderTrust === undefined
            ? []
            : [reopenTrust(state, structuredClone(input.body.folderTrust))]
      }
    if (input.mode === 'fork')
      return {
        state,
        out: [
          {
            type: 'problem',
            failure: {
              code: 'unsupported',
              message:
                'Grok forks from the open session, not from a new process.'
            },
            options: ['restart-agent']
          }
        ]
      }
    return {
      state,
      out: [
        {
          type: 'send',
          actionId: 'initialize',
          connection: stdio,
          bytes: rpcBytes('initialize', 'initialize', {
            protocolVersion: 1,
            // Grok then echoes each prompt with its promptIndex
            // (undocumented, seen in 1.0.116). A fork through a turn uses it.
            // `x.ai/folderTrust`: Grok then asks whether to trust a folder it
            // holds back (undocumented, seen in 1.0.116).
            clientCapabilities: {
              _meta: {
                'x.ai/userMessageEcho': true,
                'x.ai/folderTrust': { interactive: true }
              }
            },
            clientInfo: { name: options.clientName, version: '0.0.0' },
            _meta: { hyperOwnTurns: true }
          })
        }
      ]
    }
  },
  apply(state, entry, ctx) {
    const out: FoldOutput<Body>[] = [
      ...ToolSocket.apply(
        state.socket,
        state.tools,
        {
          turnId: state.turn?.id ?? null,
          helperId: null,
          caller: null
        },
        entry,
        ctx
      )
    ]
    if (
      entry.kind === 'write-outcome' &&
      state.toolChange !== null &&
      entry.opId ===
        opId.send(state.incarnation, `tools/${state.toolChange.id}`) &&
      entry.outcome === 'partial'
    )
      failChange(state, out, {
        code: 'host-tools-notification-partial',
        message: 'Grok did not receive the tool change.'
      })
    if (entry.kind === 'note') {
      note(state, entry, ctx.anchorAt(0), out)
      return { state, out }
    }
    // The process ended with an answer still open. Close that item once,
    // then report a cause the prompt result never arrived to carry.
    // A later exit finds the item closed and the cause already reported.
    if (entry.kind === 'exit') {
      const anchor = ctx.anchorAt(0)
      finishItem(state, anchor, out)
      // The shared exit path closes a helper that is still open, and every
      // open tool. Finish only the helper's text here, so neither is emitted twice.
      for (const helper of Object.values(state.helpers)) {
        finishHelperItem(helper, anchor, out)
        flushReaction(helper, anchor, out)
      }
      releaseLateUsage(state, anchor, out, true)
      emitWork(anchor, out, endAtExit(state.work, entry))
      const turn = state.turn
      const cause = turn?.cause ?? null
      if (turn !== null && cause !== null) {
        out.push(
          event(anchor, 'error', {
            type: 'error',
            turnId: turn.id,
            message: causeWords(cause) ?? 'Grok failed.',
            failure: GrokFailure.toFailure(cause.raw, {
              message: causeWords(cause) ?? 'Grok failed.',
              sessionId: state.hyperSessionId,
              turnId: turn.id
            }),
            retrying: false
          })
        )
        turn.cause = null
      }
      if (state.toolChange !== null)
        failChange(state, out, {
          code: 'host-tools-rejected',
          message: 'Grok exited before it answered the tool change.'
        })
      return { state, out }
    }
    const isOut = entry.kind === 'bytes' && entry.dir === 'out'
    const lines = [
      ...decodeJsonLines(state.decoders.out, entry, ctx, 'out'),
      ...decodeJsonLines(state.decoders.in, entry, ctx, 'in')
    ]
    for (const line of lines) {
      // One raw per inbound message, the decoded value, before any mapping.
      // Nothing else may push raw for this same line.
      if (!isOut) out.push(raw(line.anchor, line.value))
      try {
        const frame = frameOf(line.value)
        if (frame === null) continue
        if (isOut) outbound(state, frame, line.anchor, out)
        else
          inbound(state, frame, line.anchor, line.replayFrom, line.value, out)
      } catch {
        // The line is already raw. A mapper failure must not log it twice.
      }
    }
    return { state, out }
  }
})
