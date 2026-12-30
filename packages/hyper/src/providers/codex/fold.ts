import { createHash } from 'node:crypto'
import { PlanId } from '../../events/plan-id.js'
import { type AskEvent, currentAsk } from '../../events/question-answers.js'
import {
  type AskedQuestion,
  type HeldWork,
  isUsageEmpty,
  type McpServerStatus,
  questionAnswersSchema
} from '../../events/schema.js'
import { toolBody, toolCompletedEvent } from '../../events/tool.js'
import type { JsonValue } from '../../events/values.js'
import { decodeJsonLines } from '../../keeper/json-lines.js'
import type {
  MessageAnchor,
  RecordEntry,
  RequestId
} from '../../keeper/record.js'
import { opId, requestId, sourceKey } from '../../keeper/record.js'
import type {
  FoldContext,
  FoldOutput,
  ProviderAgent,
  ResumeHandle,
  WorkResult
} from '../contract.js'
import { confirmPrompt } from '../prompt-confirmation.js'
import { toolIdFor } from '../tool-id.js'
import { ToolSocket } from '../tool-socket.js'
import { approval as mapApproval } from './approval.js'
import { CodexFailure } from './failure.js'
import { codexGoal } from './goal.js'
import { codexEmptyHostAvailable } from './host-relay.js'
import {
  type AgentMessageItem,
  codexNotice,
  codexNotificationSchema,
  fileChangeApprovalPaths,
  isToolItem,
  readAsyncAgentQuestion,
  type ToolItem,
  threadItemSchema,
  toolOf
} from './notifications.js'
import { codexServerRequestSchema, type UserInputQuestion } from './protocol.js'
import type {
  Body,
  Frame,
  Pending,
  SavedUsage,
  State,
  TextItem
} from './state.js'
import { bytes, rejectedTurnPrefix, resolvedSettings, stdio } from './state.js'
import { threadConfiguration } from './thread-configuration.js'
import { mcpReadOutput } from './tool-ui.js'
import {
  agentCitations,
  agentDelivery,
  agentLabel,
  generatedImage,
  subAgentNotice,
  viewedImage,
  visibleError
} from './unified.js'
import {
  type AccountRateLimits,
  accountLimitsFrom,
  accountRateLimitsSchema,
  type CountedUsage,
  countUsage,
  type HeldLimits,
  incompleteTokens,
  mergeRateLimits,
  threadTokenUsageBodySchema,
  usageByModel,
  usagePrice,
  withModel
} from './usage.js'

/**
 * One request_user_input question, under Codex's own id. It takes a typed
 * answer when Codex offers "other", or has no options to pick.
 */
const userInputQuestion = (item: UserInputQuestion): AskedQuestion => {
  const options = (item.options ?? []).map(option => ({
    label: option.label,
    ...(typeof option.description === 'string'
      ? { description: option.description }
      : {})
  }))
  return {
    id: item.id,
    text: item.question,
    ...(item.header.length === 0 ? {} : { header: item.header }),
    options,
    multiSelect: false,
    allowsText: item.isOther === true || options.length === 0,
    ...(item.isSecret === true ? { secret: true as const } : {})
  }
}

const handleOf = (
  vendorSessionId: string,
  ephemeral: unknown
): ResumeHandle => ({
  vendorSessionId,
  ...(typeof ephemeral === 'boolean' ? { extra: { ephemeral } } : {})
})

const saveUsage = (usage: CountedUsage): JsonValue =>
  ({
    ...usage,
    seenTotals: [...usage.seenTotals],
    childSeen: [...usage.childSeen].map(([id, totals]) => [id, [...totals]]),
    reportedIdentity: [...usage.reportedIdentity]
  }) as unknown as JsonValue

const loadUsage = (value: JsonValue | undefined): CountedUsage | null => {
  if (
    value === undefined ||
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  )
    return null
  const saved = value as unknown as SavedUsage
  if (
    !Array.isArray(saved.seenTotals) ||
    !Array.isArray(saved.childSeen) ||
    !Array.isArray(saved.reportedIdentity)
  )
    return null
  return {
    ...saved,
    seenTotals: new Set(saved.seenTotals),
    childSeen: new Map(
      saved.childSeen.map(([id, totals]) => [id, new Set(totals)])
    ),
    reportedIdentity: new Set(saved.reportedIdentity)
  }
}

const missingResume = (error: Record<string, unknown> | null): boolean =>
  error?.['code'] === -32600 &&
  typeof error['message'] === 'string' &&
  /^(?:no rollout found for thread id\b|thread not found\b)/i.test(
    error['message']
  )

const send = (
  actionId: string,
  method: string,
  params?: unknown
): FoldOutput<Body> => ({
  type: 'send',
  actionId,
  connection: stdio,
  bytes: bytes({
    id: actionId,
    method,
    ...(params === undefined ? {} : { params })
  })
})

/** The text parts of Codex's user input, joined. */
const queuedTextOf = (input: unknown): string =>
  Array.isArray(input)
    ? input
        .flatMap((part: any) =>
          part?.type === 'text' && typeof part.text === 'string'
            ? [part.text]
            : []
        )
        .join('')
    : ''

/**
 * Codex's answers to one held-work request as a `work-result`: a list is
 * its background terminals and its queue, each item with Codex's own
 * fields; a control answers with Codex's reply, unchanged.
 */
const workResultOf = (
  answers: readonly [string, JsonValue][],
  toolItems: State['toolItems']
): WorkResult => {
  const isError = (answer: JsonValue) =>
    answer !== null && typeof answer === 'object' && 'error' in answer
  const byPart = Object.fromEntries(answers) as Record<string, any>
  // A cancel went both ways; it failed only if Codex refused both.
  if ('cancel-terminal' in byPart || 'cancel-queued' in byPart) {
    const raw = {
      terminate: byPart['cancel-terminal'] ?? null,
      delete: byPart['cancel-queued'] ?? null
    }
    if (
      byPart['cancel-terminal']?.terminated === true ||
      byPart['cancel-queued']?.deleted === true
    )
      return { op: 'cancel', raw }
    return {
      refused: {
        code: 'codex-work-not-held',
        message:
          'Codex ended no background terminal or queued message with that id.',
        detail: raw
      }
    }
  }
  const failed = answers.find(([, answer]) => isError(answer))
  if (failed !== undefined) {
    const error = (failed[1] as { error: unknown }).error as {
      message?: unknown
    } | null
    return {
      refused: {
        code: 'codex-work-refused',
        message:
          typeof error?.message === 'string'
            ? error.message
            : 'Codex refused the request.',
        detail: failed[1]
      }
    }
  }
  if ('terminals' in byPart || 'queue' in byPart) {
    const terminals: any[] = Array.isArray(byPart['terminals']?.data)
      ? byPart['terminals'].data
      : []
    const queue: any[] = Array.isArray(byPart['queue']?.data)
      ? byPart['queue'].data
      : []
    const work: HeldWork[] = [
      ...terminals
        .filter(terminal => typeof terminal?.processId === 'string')
        .map((terminal): HeldWork => {
          const turnId =
            typeof terminal.itemId === 'string'
              ? toolItems[terminal.itemId]?.turnId
              : undefined
          return {
            workId: terminal.processId,
            kind: 'task',
            what: 'command',
            state: 'running',
            ...(typeof terminal.itemId === 'string'
              ? { toolCallId: terminal.itemId }
              : {}),
            ...(turnId === undefined ? {} : { createdInTurn: turnId }),
            ...(typeof terminal.command === 'string'
              ? { command: terminal.command }
              : {}),
            raw: terminal as JsonValue
          }
        }),
      ...queue
        .filter(item => typeof item?.id === 'string')
        .map(
          (item, position): HeldWork => ({
            workId: item.id,
            kind: 'queued',
            state: 'pending',
            text: queuedTextOf(item.input),
            position,
            raw: item as JsonValue
          })
        )
    ]
    return { op: 'list', work }
  }
  const [part, answer] = answers[0] ?? ['cancel', null]
  return {
    op:
      part === 'reorder' || part === 'edit' || part === 'start'
        ? part
        : 'cancel',
    raw: answer
  }
}

const notice = (actionId: string, method: string): FoldOutput<Body> => ({
  type: 'send',
  actionId,
  connection: stdio,
  bytes: bytes({ method })
})

// A single keeper chunk can contain calls by different Codex threads. Feed
// each complete MCP line to ToolSocket with the caller recorded on that line.
const applySocket = (
  state: State,
  entry: RecordEntry,
  context: FoldContext
): readonly FoldOutput<never>[] => {
  const origin = (value: unknown) => {
    const frame =
      value !== null && typeof value === 'object'
        ? (value as Record<string, any>)
        : {}
    const meta = frame['params']?._meta ?? {}
    const details = meta['x-codex-turn-metadata'] ?? {}
    const thread =
      typeof meta.threadId === 'string' ? meta.threadId : details.thread_id
    const turn =
      typeof details.turn_id === 'string'
        ? details.turn_id
        : ((typeof thread === 'string'
            ? state.helperThreads[thread]
            : undefined) ?? state.turn)
    return {
      turnId: turn ?? null,
      helperId:
        typeof thread === 'string' &&
        state.thread !== null &&
        thread !== state.thread
          ? thread
          : null,
      caller: null
    }
  }
  if (
    entry.kind !== 'bytes' ||
    entry.dir !== 'in' ||
    !entry.connection.startsWith('hyper-tools#')
  )
    return ToolSocket.apply(
      state.socket,
      state.declaredTools,
      origin(null),
      entry,
      context
    )
  const out: FoldOutput<never>[] = []
  let start = context.startByte
  for (let i = start; i < entry.bytes.length; i++) {
    if (entry.bytes[i] !== 10) continue
    const pending = state.socket.decoders[entry.connection]?.bytes ?? []
    const line = Buffer.concat([
      Buffer.from(pending),
      Buffer.from(entry.bytes.subarray(start, i))
    ])
    let frame: unknown
    try {
      frame = JSON.parse(line.toString('utf8'))
    } catch {
      frame = null
    }
    const socketOut = ToolSocket.apply(
      state.socket,
      state.declaredTools,
      origin(frame),
      { ...entry, bytes: entry.bytes.subarray(0, i + 1) },
      { ...context, startByte: start }
    )
    if (
      socketOut.some(item => item.type === 'request-opened') &&
      frame !== null &&
      typeof frame === 'object' &&
      !Array.isArray(frame)
    ) {
      const id = (frame as Record<string, any>)['params']?._meta?.callId
      if (typeof id === 'string') state.socketItems.add(id)
    }
    out.push(...socketOut)
    start = i + 1
  }
  if (start < entry.bytes.length)
    out.push(
      ...ToolSocket.apply(
        state.socket,
        state.declaredTools,
        origin(null),
        entry,
        { ...context, startByte: start }
      )
    )
  return out
}

const threadConfig = (
  state: State,
  resumeThread: string | null,
  liveTools = state.liveTools
) => ({
  ...threadConfiguration(state, liveTools),
  ...(resumeThread === null
    ? {}
    : { threadId: resumeThread, excludeTurns: true }),
  ...(state.startup === 'fork' && resumeThread === null
    ? {
        threadId: state.forkSource,
        excludeTurns: true,
        ephemeral: state.forkEphemeral,
        ...(state.forkTurn === null ? {} : { lastTurnId: state.forkTurn })
      }
    : {})
})

/**
 * The thread's start, or first the goal call the agent was started with:
 * Codex takes a pause or clear for a thread it has not loaded, and the
 * resume then starts no goal turn. The resume follows that call's answer.
 */
const startThreadOrGoal = (
  state: State,
  liveTools: boolean
): FoldOutput<Body> => {
  const before = state.beforeResume
  if (before === null || before.sent || state.resume === null)
    return startThread(state, liveTools)
  before.sent = true
  before.thread = liveTools
  return send(
    `command/${before.commandId}/0`,
    before.command.type === 'clear-goal'
      ? 'thread/goal/clear'
      : 'thread/goal/set',
    before.command.type === 'clear-goal'
      ? { threadId: state.resume, origin: 'user' }
      : { threadId: state.resume, status: 'paused', origin: 'user' }
  )
}

const startThread = (state: State, liveTools: boolean): FoldOutput<Body> =>
  send(
    'thread',
    state.startup === 'fork'
      ? 'thread/fork'
      : state.resume === null
        ? 'thread/start'
        : 'thread/resume',
    threadConfig(state, state.resume, liveTools)
  )

const mcpServerKey = (server: McpServerStatus): string =>
  JSON.stringify([server.name, server['environmentId'] ?? null])

export const createFold = (
  clientName: string
): ProviderAgent<State, Body>['fold'] => ({
  initial(input) {
    const body = input.mode === 'continue' ? input.body : null
    const previousUsage = loadUsage(body?.previousUsage)
    const savedLimits =
      body?.limitsState !== null &&
      typeof body?.limitsState === 'object' &&
      !Array.isArray(body.limitsState)
        ? (body.limitsState as {
            ready?: boolean
            pending?: Array<{
              body: AccountRateLimits
              seq: number
              at: number
            }>
            sentSeq?: number | null
          })
        : undefined
    const previousUsages: Record<string, CountedUsage> = {}
    for (const [turn, snapshot] of Object.entries(body?.previousUsages ?? {})) {
      const usage = loadUsage(snapshot)
      if (usage !== null) previousUsages[turn] = usage
    }
    if (
      previousUsage !== null &&
      body?.previousTurn !== undefined &&
      previousUsages[body.previousTurn] === undefined
    )
      previousUsages[body.previousTurn] = previousUsage
    const state: State = {
      sessionId: input.sessionId,
      plans: {},
      planIds: body?.planIds ?? {},
      bytes: [],
      outBytes: [],
      outAnchor: null,
      rpc: {},
      socket:
        input.mode === 'continue'
          ? structuredClone(body?.socket ?? ToolSocket.initial())
          : ToolSocket.initial({ listChanged: true }),
      socketItems: new Set(body?.socketItems),
      liveTools: input.mode === 'continue' && body?.liveTools === true,
      personSummary:
        input.mode === 'continue' && typeof body?.personSummary === 'string'
          ? body.personSummary
          : null,
      readsPersonConfig: false,
      hostChange: null,
      declaredTools:
        input.mode === 'continue'
          ? structuredClone(body?.socket?.selected ?? input.tools)
          : input.tools,
      socketServer: ToolSocket.server(input, undefined, undefined, {
        includeEmpty:
          input.socketRoot !== undefined &&
          input.tools.name !== undefined &&
          codexEmptyHostAvailable({
            ...input,
            settings: body?.settings ?? input.settings
          })
      }),
      rpcFrames: {},
      retriedPrompts: new Set(),
      recovery: null,
      promptTurns: { ...body?.promptTurns },
      pendingPromptReplies: new Set(body?.pendingPromptReplies),
      continuing: null,
      unattributedTurns: new Set(body?.unattributedTurns),
      heldTasks: { ...body?.heldTasks },
      heldQueue: { ...body?.heldQueue },
      queueRemovals: [],
      cancelledWork: [],
      cancelAsked: {},
      workRequests: {},
      goalActive: body?.goalActive ?? false,
      turnCauses: {},
      vendorTurn: null,
      steers: Object.fromEntries(
        Object.entries(body?.stoppedSteers ?? {}).map(([id, turnId]) => [
          id,
          { accepted: true, stopped: true, turnId }
        ])
      ),
      anchor: null,
      thread: body?.thread ?? null,
      turn: null,
      helpers: [],
      helperThreads: {},
      openHelpers: [],
      usage: previousUsages,
      heldUsage: [],
      helperTotals: body?.helperTotals ?? {},
      helperParents: body?.helperParents ?? {},
      heldHelperRequests:
        (body?.heldHelperRequests as State['heldHelperRequests'] | undefined) ??
        [],
      awaitingHelpers: body?.awaitingHelpers ?? {},
      previousTurn: body?.previousTurn ?? null,
      terminalError: null,
      interruptReason: null,
      stoppedTurns: new Set(body?.stoppedTurns),
      endedToolIds: new Set(body?.endedToolIds),
      mcpFailures: new Set(body?.mcpFailures),
      // A checkpoint can reattach to the same app-server. A new process
      // starts without a checkpoint and learns its servers from Codex.
      mcpServers: new Map(
        body?.mcpServers?.map(server => [mcpServerKey(server), server])
      ),
      interruptedTurns: new Set(body?.interruptedTurns),
      terminalRequests: structuredClone(body?.terminalRequests ?? {}),
      interruptRequests: { ...body?.interruptRequests },
      compactionAttempt: null,
      compactionTurn: null,
      compactionTokensAfter: null,
      compact: null,
      limits:
        body?.limitsSnapshot &&
        typeof body.limitsSnapshot === 'object' &&
        !Array.isArray(body.limitsSnapshot)
          ? (body.limitsSnapshot as unknown as HeldLimits)
          : null,
      limitsReady: savedLimits?.ready ?? body?.limitsSnapshot !== undefined,
      limitsPending: savedLimits?.pending ?? [],
      limitsSentSeq: savedLimits?.sentSeq ?? null,
      pending: Object.fromEntries(
        Object.entries(body?.asyncPending ?? {}).map(([id, saved]) => [
          id,
          {
            id: saved.id,
            turn: saved.turn,
            thread: saved.thread,
            method: 'async-agent-question',
            asyncQuestion: currentAsk(saved.question)
          }
        ])
      ),
      asyncAnswers: { ...body?.asyncAnswers },
      asyncSeen: body?.asyncSeen ?? [],
      settings:
        input.mode === 'continue'
          ? (body?.settings ?? {})
          : resolvedSettings(input.settings),
      tools: input.mode === 'continue' ? [] : input.tools.tools,
      startup: input.mode,
      forkSource: input.mode === 'fork' ? input.source.vendorSessionId : null,
      forkEphemeral: input.mode === 'fork' && input.ephemeral === true,
      forkTurn:
        input.mode === 'fork' && input.point.kind === 'through-turn'
          ? input.point.turnId
          : null,
      resume: input.mode === 'resume' ? input.resume.vendorSessionId : null,
      beforeResume:
        input.mode === 'resume' && input.beforeResume !== undefined
          ? { ...input.beforeResume, sent: false, thread: null }
          : null,
      textItems: new Map(body?.textItems),
      agentItems: {},
      toolItems: structuredClone(body?.toolItems ?? {}),
      filePaths: {}
    }
    return {
      state,
      out:
        input.mode === 'continue'
          ? [
              ...Object.entries(state.terminalRequests).flatMap(
                ([actionId, request]) =>
                  state.thread === null
                    ? []
                    : [
                        send(actionId, 'thread/backgroundTerminals/terminate', {
                          threadId: state.thread,
                          processId: request.processId
                        })
                      ]
              ),
              ...Object.entries(state.pending).flatMap(([id, pending]) =>
                pending.asyncQuestion === undefined
                  ? []
                  : [
                      {
                        type: 'request-opened' as const,
                        request: id as RequestId,
                        what: {
                          kind: 'question' as const,
                          confirmsAnswers: true as const,
                          origin: {
                            turnId: null,
                            helperId: null,
                            caller: null
                          },
                          question: pending.asyncQuestion
                        }
                      }
                    ]
              )
            ]
          : [
              send('initialize', 'initialize', {
                clientInfo: {
                  name: clientName,
                  title: clientName,
                  version: '0.0.0'
                },
                capabilities: {
                  experimentalApi: true,
                  optOutNotificationMethods: []
                },
                // Read back from the record: only an agent this Hyper started
                // is asked for the person's config. Codex ignores the field.
                _meta: { hyperPersonConfig: true }
              })
            ]
    }
  },
  apply(state, entry, context) {
    const out: FoldOutput<Body>[] = []
    const change = ToolSocket.settleChange(
      state.socket,
      state.hostChange,
      entry,
      'Codex'
    )
    state.hostChange = change.change
    if (change.tools !== undefined) state.declaredTools = change.tools
    out.push(...change.out)
    out.push(...applySocket(state, entry, context))
    // Codex never restarts a dead MCP server; a reload starts it again on the next turn.
    if (
      (entry.kind === 'connection-closed' ||
        entry.kind === 'connection-broken') &&
      entry.connection.startsWith('hyper-tools#')
    )
      out.push(
        send(`hyper/mcp-reload/${entry.connection}`, 'config/mcpServer/reload')
      )
    const flushTerminalError = (anchor: MessageAnchor) => {
      if (state.terminalError === null || state.turn === null) return
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'error', vendorId: state.turn }),
        event: {
          type: 'error',
          turnId: state.turn,
          message: visibleError(state.terminalError.message),
          retrying: false
        }
      })
      state.terminalError = null
    }
    const finishText = (id: string, item: TextItem, anchor: MessageAnchor) => {
      const { metadata } = item
      out.push({
        type: 'final',
        vendorItemId: id,
        key: sourceKey({ anchor, kind: 'final', vendorId: id }),
        event: {
          type: item.kind === 'text' ? 'text.completed' : 'reasoning.completed',
          itemId: id,
          text: item.text,
          turnId: item.turnId,
          ...(item.helperId === undefined ? {} : { helperId: item.helperId }),
          ...(metadata === undefined
            ? {}
            : {
                label: metadata.label,
                ...(metadata.delivery === undefined
                  ? {}
                  : { delivery: metadata.delivery }),
                ...(metadata.citations === undefined
                  ? {}
                  : { citations: metadata.citations })
              })
        }
      })
    }
    const finishOpenText = (
      anchor: MessageAnchor,
      turnId?: string,
      replacement?: string
    ) => {
      let beforeReplacement = replacement !== undefined
      for (const [id, item] of state.textItems) {
        if (turnId !== undefined && item.turnId !== turnId) continue
        if (id === replacement) beforeReplacement = false
        state.textItems.delete(id)
        if (item.completed || item.text.length === 0) continue
        const replaced =
          beforeReplacement &&
          item.kind === 'text' &&
          item.metadata?.phased === true &&
          item.metadata.label === 'final_answer'
        if (!replaced) finishText(id, item, anchor)
      }
    }
    if (entry.kind === 'exit') {
      const anchor = context.anchorAt(0)
      finishOpenText(anchor)
      flushTerminalError(anchor)
      // Background terminals end with the app-server that runs them (seen
      // live); the queue is Codex's own store and stays.
      const exit = { exit: { code: entry.code, signal: entry.signal } }
      for (const processId of Object.keys(state.heldTasks))
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'work.ended', vendorId: processId }),
          event: {
            type: 'work.ended',
            workId: processId,
            state: 'failed',
            raw: exit
          }
        })
      state.heldTasks = {}
      return { state, out }
    }
    const publishLimits = (held: HeldLimits, anchor: MessageAnchor) => {
      state.limits = held
      const limits = accountLimitsFrom(held)
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'limits' }),
        event: { type: 'limits', ...limits }
      })
    }
    const failedLimitsRead = (anchor: MessageAnchor) => {
      let held: HeldLimits | null = null
      for (const pending of state.limitsPending)
        held = mergeRateLimits(held, pending.body, pending.at, 'partial')
      state.limitsPending = []
      state.limitsReady = true
      if (held !== null) publishLimits(held, anchor)
    }
    // The compaction's request did not reach Codex whole, so no turn and no
    // answer will come for it. It is the command's second action, after the
    // note.
    if (
      entry.kind === 'write-outcome' &&
      state.compact !== null &&
      state.compact.turnId === null &&
      entry.outcome !== 'written' &&
      entry.opId ===
        opId.command(context.incarnation, state.compact.commandId, 1)
    )
      state.compact = null
    if (entry.kind === 'note') {
      let record: any
      try {
        record = JSON.parse(Buffer.from(entry.bytes).toString())
      } catch {
        return { state, out }
      }
      const note = record?.note
      if (
        record?.type === 'command-note' &&
        note?.type === 'codex-host-tools' &&
        typeof record.commandId === 'string'
      ) {
        const tools = note.tools as State['declaredTools']
        const change = ToolSocket.beginChange(
          state.socket,
          state.declaredTools,
          tools,
          record.commandId,
          context
        )
        state.declaredTools = tools
        state.hostChange = change.change
        out.push(...change.out)
        return { state, out }
      }
      if (
        record?.type === 'interrupt-intent' &&
        record.reason === 'stop' &&
        state.turn !== null
      ) {
        state.interruptReason = 'stop'
        for (const steer of Object.values(state.steers))
          if (steer.turnId === state.turn) steer.stopped = true
        state.stoppedTurns.add(state.turn)
        return { state, out }
      }
      // Stop with no turn while a compaction is asked for and has no turn
      // yet: the request is given up, so messages waiting behind it go on.
      // It ends as cancelled, in the place of the turn that never came. The
      // stop arrives as a refused interrupt, or as the cancelling of a prompt
      // that waited behind the compaction.
      if (
        ((record?.type === 'interrupt-intent' && record.reason === 'stop') ||
          record?.type === 'prompt-wait-cancelled') &&
        state.turn === null &&
        state.compact !== null &&
        state.compact.turnId === null
      ) {
        const anchor = context.anchorAt(0)
        const attemptId = sourceKey({ anchor, kind: 'compaction.attempt' })
        const asked = {
          commandId: state.compact.commandId,
          trigger: 'manual' as const
        }
        state.compact = null
        out.push(
          {
            type: 'event',
            key: sourceKey({ anchor, kind: 'compaction.started' }),
            event: { type: 'compaction.started', attemptId, ...asked }
          },
          {
            type: 'event',
            key: sourceKey({ anchor, kind: 'compaction.finished' }),
            event: {
              type: 'compaction.finished',
              attemptId,
              outcome: 'cancelled',
              message: null,
              ...asked,
              by: 'stop' as const
            }
          }
        )
        return { state, out }
      }
      // Keeper refused the compaction request's write: Codex never saw it.
      if (
        record?.type === 'command-write-refused' &&
        state.compact !== null &&
        state.compact.turnId === null &&
        record.commandId === state.compact.commandId
      ) {
        state.compact = null
        return { state, out }
      }
      if (
        record?.type === 'command-note' &&
        note?.type === 'codex-compact' &&
        typeof record.commandId === 'string'
      ) {
        state.compact = { commandId: record.commandId, turnId: null }
        return { state, out }
      }
      if (
        record?.type === 'command-note' &&
        note?.type === 'codex-continue' &&
        typeof note.turnId === 'string' &&
        typeof record.commandId === 'string'
      ) {
        state.continuing = { commandId: record.commandId, turnId: note.turnId }
        return { state, out }
      }
      // A declined async question: nothing went to Codex; the ask closes.
      if (
        record?.type === 'command-note' &&
        note?.type === 'codex-async-decline' &&
        typeof note.request === 'string' &&
        typeof record.commandId === 'string'
      ) {
        const pending = state.pending[note.request]
        if (pending?.asyncQuestion !== undefined) {
          out.push({
            type: 'event',
            key: sourceKey({
              anchor: context.anchorAt(0),
              kind: 'question.answered',
              vendorId: note.request
            }),
            event: {
              type: 'question.answered',
              questionId: pending.asyncQuestion.questionId,
              answers: {},
              text: '',
              outcome: 'declined',
              ...(pending.turn === '' ? {} : { turnId: pending.turn })
            }
          })
          out.push({
            type: 'reply-disposition',
            request: note.request as RequestId,
            commandId: record.commandId,
            status: 'accepted'
          })
          out.push({
            type: 'request-closed',
            request: note.request as RequestId,
            how: 'answered'
          })
          delete state.pending[note.request]
        }
        return { state, out }
      }
      if (
        record?.type === 'command-note' &&
        note?.type === 'codex-async-answer' &&
        typeof note.request === 'string' &&
        typeof note.text === 'string' &&
        typeof record.commandId === 'string'
      ) {
        const pending = state.pending[note.request]
        const answers = questionAnswersSchema.safeParse(note.answers)
        if (pending) {
          state.asyncAnswers[record.commandId] = {
            request: note.request,
            text: note.text,
            ...(answers.success ? { answers: answers.data } : {})
          }
        }
        return { state, out }
      }
      if (
        record?.type === 'command-note' &&
        note?.type === 'codex-settings' &&
        note.settings !== null &&
        typeof note.settings === 'object' &&
        !Array.isArray(note.settings)
      ) {
        state.settings = note.settings
        if (typeof record.commandId === 'string')
          out.push({
            type: 'settings-result',
            commandId: record.commandId,
            result: {
              kind: 'applied',
              reported: {
                model: state.settings['model'],
                settings: state.settings['settings'] ?? {}
              }
            }
          })
        return { state, out }
      }
      return { state, out }
    }
    const publishUsage = (turn: string, anchor: MessageAnchor) => {
      const usage = state.usage[turn]
      if (usage === undefined) return
      const missing = (state.awaitingHelpers[turn]?.length ?? 0) > 0
      const tokens = missing ? incompleteTokens(usage.tokens) : usage.tokens
      const cost = missing ? null : usagePrice(usage)
      const { byModel } = usageByModel({
        missing,
        tokens: usage.tokens,
        cost,
        models: usage.models
      })
      if (isUsageEmpty({ tokens, cost })) return
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'usage', vendorId: turn }),
        event: {
          type: 'usage',
          turnId: turn,
          model: usage.model || null,
          tokens,
          cost,
          context: usage.context,
          ...(byModel === undefined ? {} : { byModel })
        }
      })
    }
    const projectUsage = (
      turn: string,
      childThreadId: string | null,
      body: JsonValue,
      anchor: MessageAnchor
    ) => {
      const parsed = threadTokenUsageBodySchema.safeParse(body)
      if (!parsed.success) return
      const wasAwaited =
        childThreadId !== null &&
        (state.awaitingHelpers[turn]?.includes(childThreadId) ?? false)
      if (childThreadId !== null)
        state.awaitingHelpers[turn] = (
          state.awaitingHelpers[turn] ?? []
        ).filter(id => id !== childThreadId)
      const marker = parsed.data.total.totalTokens
      if (
        childThreadId !== null &&
        state.helperTotals[childThreadId]?.includes(marker)
      ) {
        if (wasAwaited) publishUsage(turn, anchor)
        return
      }
      const model =
        state.usage[turn]?.model ??
        (typeof state.settings['model'] === 'string'
          ? state.settings['model']
          : '')
      const counted = countUsage(state.usage[turn] ?? null, parsed.data, {
        model,
        childThreadId
      })
      if (counted === null) return
      if (childThreadId !== null)
        state.helperTotals[childThreadId] = [
          ...(state.helperTotals[childThreadId] ?? []),
          marker
        ]
      const usage = withModel(counted.usage, model)
      state.usage[turn] = usage
      publishUsage(turn, anchor)
    }
    const noteAgent = (item: AgentMessageItem) => {
      const previous =
        state.agentItems[item.id] ?? state.textItems.get(item.id)?.metadata
      const label = agentLabel(previous, item.phase)
      const delivery = agentDelivery(previous?.delivery, item.delivery)
      const citations = agentCitations(previous?.citations, item.memoryCitation)
      const next = {
        ...label,
        ...(delivery === undefined ? {} : { delivery }),
        ...(citations === undefined ? {} : { citations })
      }
      state.agentItems[item.id] = next
      const tracked = state.textItems.get(item.id)
      if (tracked !== undefined) tracked.metadata = next
      return next
    }
    const terminateStopped = (turnId: string, itemId: string) => {
      const tool = state.toolItems[itemId]
      if (
        !state.interruptedTurns.has(turnId) ||
        tool?.processId === undefined ||
        tool.digest !== undefined ||
        tool.stopFailed ||
        state.thread === null
      )
        return
      const actionId = `stop-terminal/${encodeURIComponent(turnId)}/${encodeURIComponent(itemId)}/${encodeURIComponent(tool.processId)}`
      if (state.terminalRequests[actionId] !== undefined) return
      state.terminalRequests[actionId] = {
        turnId,
        itemId,
        processId: tool.processId
      }
      out.push(
        send(actionId, 'thread/backgroundTerminals/terminate', {
          threadId: state.thread,
          processId: tool.processId
        })
      )
    }
    const projectTool = (
      item: ToolItem,
      method: 'item/started' | 'item/completed',
      turnId: string,
      anchor: MessageAnchor,
      ownMcp = false,
      helperId?: string,
      /** Codex's item as it sent it, before Hyper's schema read it. */
      rawItem?: JsonValue
    ) => {
      const described = toolOf(item)
      const id = item.id
      if (state.endedToolIds.has(id)) return
      let tracked = state.toolItems[id]
      const start = () => {
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'tool.started', vendorId: id }),
          event: {
            type: 'tool.started',
            toolCallId: id,
            itemId: id,
            name:
              ownMcp && item.type === 'mcpToolCall'
                ? item.tool
                : described.tool.name,
            kind: ownMcp ? 'host' : described.tool.kind,
            ...(ownMcp && item.type === 'mcpToolCall'
              ? { nativeName: `${item.server}__${item.tool}` }
              : {}),
            input: described.tool.input,
            ...(described.durationMs === undefined
              ? {}
              : { durationMs: described.durationMs }),
            ...(described.tool.subject === undefined
              ? {}
              : { subject: described.tool.subject }),
            turnId,
            ...(helperId === undefined ? {} : { helperId })
          }
        })
      }
      if (method === 'item/started') {
        if (tracked === undefined) {
          tracked = { output: '', started: true, turnId }
          state.toolItems[id] = tracked
          start()
        }
        if (described.nativeActivity) tracked.nativeActivity = true
        if (described.durationMs !== undefined)
          tracked.durationMs = described.durationMs
        if (item.type === 'commandExecution') {
          tracked.command = true
          tracked.item = rawItem ?? (item as JsonValue)
          if (typeof item.processId === 'string' && item.processId.length > 0)
            tracked.processId = item.processId
          terminateStopped(turnId, id)
        }
        return
      }
      // A background terminal ended: its held work ends, as Codex reports it,
      // or cancelled when Hyper asked Codex to terminate it.
      const heldId =
        item.type === 'commandExecution'
          ? (tracked?.processId ??
            (typeof item.processId === 'string' ? item.processId : undefined))
          : undefined
      if (heldId !== undefined && state.heldTasks[heldId] !== undefined) {
        delete state.heldTasks[heldId]
        const terminated =
          state.cancelledWork.includes(heldId) ||
          Object.values(state.terminalRequests).some(
            request => request.processId === heldId
          )
        state.cancelledWork = state.cancelledWork.filter(id => id !== heldId)
        workEvent(anchor, {
          type: 'work.ended',
          workId: heldId,
          state: terminated
            ? 'cancelled'
            : described.status === 'completed' &&
                (described.exitCode === null || described.exitCode === 0)
              ? 'done'
              : 'failed',
          raw: rawItem ?? (item as JsonValue)
        })
      }
      if (tracked?.digest === 'terminal-stopped') return
      if (tracked === undefined) {
        tracked = { output: '', started: true, turnId }
        state.toolItems[id] = tracked
        start()
      }
      const exitCode = described.exitCode
      const status =
        (state.stoppedTurns.has(turnId) && !tracked.stopFailed) ||
        (state.turn === turnId &&
          state.interruptReason !== null &&
          !tracked.stopFailed)
          ? 'stopped'
          : described.status === 'completed' &&
              (exitCode === null || exitCode === 0)
            ? 'completed'
            : 'failed'
      const output =
        status === 'stopped'
          ? ''
          : item.type === 'commandExecution'
            ? item.aggregatedOutput || tracked.output
            : described.tool.output.join('')
      const body = toolBody(described)
      const digest = JSON.stringify({
        status,
        output,
        exitCode,
        body,
        subject: described.tool.subject
      })
      if (tracked.digest === digest) return
      tracked.digest = digest
      const event = toolCompletedEvent({
        sessionId: state.sessionId,
        turnId,
        toolCallId: id,
        itemId: id,
        output,
        status,
        ...(exitCode === null ? {} : { exitCode }),
        ...(described.tool.subject === undefined
          ? {}
          : { subject: described.tool.subject }),
        ...body
      })
      const { sessionId: _sessionId, ...unified } = event
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'tool.completed', vendorId: id }),
        event: { ...unified, ...(helperId === undefined ? {} : { helperId }) }
      })
    }
    const plan = (
      anchor: MessageAnchor,
      role: 'prose' | 'steps',
      planId: string,
      turnId: string,
      data: {
        text?: string
        steps?: { text: string; status: string }[]
        explanation?: string
      }
    ) => {
      const previous = state.planIds[role]
      if (previous !== undefined && previous !== planId) {
        out.push({
          type: 'event',
          key: sourceKey({
            anchor,
            kind: 'plan.cleared',
            vendorId: previous
          }),
          event: {
            type: 'plan',
            state: 'cleared',
            role,
            planId: previous,
            turnId
          }
        })
      }
      state.planIds[role] = planId
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'plan.snapshot', vendorId: planId }),
        event: {
          type: 'plan',
          state: 'snapshot',
          role,
          planId,
          turnId,
          ...data
        }
      })
    }
    const workEvent = (
      anchor: MessageAnchor,
      event:
        | { type: 'work.changed'; work: HeldWork }
        | {
            type: 'work.ended'
            workId: string
            state: 'done' | 'failed' | 'cancelled'
            raw: JsonValue
          }
    ) =>
      out.push({
        type: 'event',
        key: sourceKey({
          anchor,
          kind: event.type,
          vendorId:
            event.type === 'work.changed' ? event.work.workId : event.workId
        }),
        event
      })
    const queuedText = queuedTextOf
    /** A held background terminal as `HeldWork`; `raw` is Codex's own item. */
    const taskWork = (
      processId: string,
      held: { itemId: string; turnId?: string; item: JsonValue },
      command?: string
    ): HeldWork => {
      const item = held.item as Record<string, unknown> | null
      const line =
        command ??
        (typeof item?.['command'] === 'string' ? item['command'] : undefined)
      return {
        workId: processId,
        kind: 'task',
        what: 'command',
        state: 'running',
        toolCallId: held.itemId,
        ...(held.turnId === undefined ? {} : { createdInTurn: held.turnId }),
        ...(line === undefined ? {} : { command: line }),
        raw: held.item
      }
    }
    /** A queued submission as `HeldWork`; `raw` is Codex's own item. */
    const queuedWork = (item: any, position: number): HeldWork => ({
      workId: String(item.id),
      kind: 'queued',
      state: 'pending',
      text: queuedText(item.input),
      position,
      raw: item as JsonValue
    })
    const isOut = entry.kind === 'bytes' && entry.dir === 'out'
    const decoder = isOut
      ? { bytes: state.outBytes, anchor: state.outAnchor }
      : state
    const messages = decodeJsonLines(
      decoder,
      entry,
      context,
      isOut ? 'out' : 'in'
    )
    if (isOut) {
      state.outBytes = decoder.bytes
      state.outAnchor = decoder.anchor
    }
    if (!isOut) {
      for (const { anchor, value } of messages) {
        const frame =
          value !== null && typeof value === 'object' && !Array.isArray(value)
            ? (value as Frame)
            : null
        const label =
          frame?.method ??
          (frame?.id === undefined
            ? undefined
            : state.rpc[JSON.stringify(frame.id)])
        out.push({
          type: 'raw',
          key: sourceKey({ anchor, kind: 'raw' }),
          frame: value as JsonValue,
          ...(label === undefined ? {} : { label })
        })
      }
    }
    const queued = [...messages]
    for (let messageIndex = 0; messageIndex < queued.length; messageIndex++) {
      const { anchor, value, replayFrom } = queued[messageIndex]!
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        continue
      }
      const releaseHelperRequests = (helperId: string) => {
        const ready = state.heldHelperRequests.filter(
          item => (item.value as Frame).params?.['threadId'] === helperId
        )
        state.heldHelperRequests = state.heldHelperRequests.filter(
          item => (item.value as Frame).params?.['threadId'] !== helperId
        )
        queued.splice(messageIndex + 1, 0, ...ready)
      }
      let frame = value as Frame
      const p = frame.params ?? {}
      const helperId =
        typeof p['threadId'] === 'string' &&
        state.thread !== null &&
        p['threadId'] !== state.thread &&
        (state.helperThreads[p['threadId']] !== undefined ||
          state.helperParents[p['threadId']] !== undefined)
          ? p['threadId']
          : undefined
      if (
        !isOut &&
        frame.id !== undefined &&
        typeof p['threadId'] === 'string' &&
        state.thread !== null &&
        p['threadId'] !== state.thread &&
        state.helperParents[p['threadId']] === undefined &&
        [
          'item/tool/call',
          'item/tool/requestUserInput',
          'item/commandExecution/requestApproval',
          'item/fileChange/requestApproval'
        ].includes(frame.method ?? '')
      ) {
        state.heldHelperRequests.push({
          anchor,
          value: value as JsonValue,
          replayFrom
        })
        continue
      }
      if (isOut) {
        // A held-work request: its frames are `<command id>/<part>`.
        if (
          typeof frame.id === 'string' &&
          frame.id.startsWith('work/') &&
          typeof frame.method === 'string'
        ) {
          const cut = frame.id.lastIndexOf('/')
          const commandId = frame.id.slice(0, cut)
          const part = frame.id.slice(cut + 1)
          state.workRequests[commandId] ??= {}
          const parts = state.workRequests[commandId]
          // A list is two requests: wait for both answers.
          for (const name of part === 'terminals' || part === 'queue'
            ? ['terminals', 'queue']
            : part === 'cancel-terminal' || part === 'cancel-queued'
              ? ['cancel-terminal', 'cancel-queued']
              : [part])
            if (!(name in parts)) parts[name] = null
          const params = (frame.params ?? {}) as Record<string, unknown>
          // Marked as cancelled only once Codex answers that it ended it.
          if (
            frame.method === 'thread/backgroundTerminals/terminate' &&
            typeof params['processId'] === 'string'
          )
            state.cancelAsked[frame.id] = params['processId']
          if (
            frame.method === 'thread/queue/delete' &&
            typeof params['queuedSubmissionId'] === 'string'
          )
            state.cancelAsked[frame.id] = params['queuedSubmissionId']
        }
        if (
          frame.method === 'turn/start' &&
          typeof frame.id === 'string' &&
          frame.id.startsWith('command/') &&
          frame.id.endsWith('/0')
        ) {
          const commandId = frame.id.slice('command/'.length, -'/0'.length)
          state.pendingPromptReplies.add(commandId)
        }
        if (
          frame.method === 'thread/compact/start' &&
          typeof frame.id === 'string' &&
          frame.id.startsWith('command/') &&
          frame.id.endsWith('/0')
        )
          state.compact = {
            commandId: frame.id.slice('command/'.length, -'/0'.length),
            turnId: null
          }
        if (
          frame.method === 'account/rateLimits/read' &&
          frame.id === 'limits/read/0'
        )
          state.limitsSentSeq = entry.stamp.seq
        if (frame.id !== undefined && frame.result !== undefined) {
          for (const [id, pending] of Object.entries(state.pending)) {
            if (
              pending.method !== 'item/tool/requestUserInput' ||
              pending.id !== frame.id ||
              frame.result['answers'] === undefined
            )
              continue
            // The answers and their text come from the answer command.
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'question.answered',
                vendorId: id
              }),
              event: {
                type: 'question.answered',
                questionId: id,
                turnId: pending.turn
              }
            })
          }
        }
        if (frame.id !== undefined && frame.method !== undefined) {
          // The mark is in the record from the first byte. No mark means an
          // older Hyper started this agent.
          if (frame.method === 'initialize')
            state.readsPersonConfig = p['_meta']?.hyperPersonConfig === true
          if (
            frame.method === 'turn/interrupt' &&
            typeof p['turnId'] === 'string'
          )
            state.interruptRequests[JSON.stringify(frame.id)] = p['turnId']
          state.rpc[JSON.stringify(frame.id)] = frame.method
          if (
            frame.method === 'turn/start' ||
            frame.method === 'thread/start' ||
            frame.method === 'thread/fork' ||
            frame.method === 'thread/resume' ||
            frame.method === 'turn/interrupt'
          )
            state.rpcFrames[JSON.stringify(frame.id)] = frame
        }
        if (
          frame.method === 'turn/steer' &&
          typeof p['clientUserMessageId'] === 'string'
        )
          state.steers[p['clientUserMessageId']] = {
            accepted: false,
            stopped: false,
            turnId:
              typeof p['expectedTurnId'] === 'string'
                ? p['expectedTurnId']
                : null
          }
        continue
      }
      // Startup reports cover the process, including servers reported by
      // other threads. Keep the legacy failure event scoped as before.
      if (
        frame.method === 'mcpServer/startupStatus/updated' &&
        typeof p['name'] === 'string' &&
        typeof p['status'] === 'string'
      ) {
        const server = p as McpServerStatus & { name: string }
        state.mcpServers.set(mcpServerKey(server), server)
        out.push({
          type: 'event',
          key: sourceKey({
            anchor,
            kind: 'mcp-startup-status',
            vendorId: server.name
          }),
          event: {
            type: 'notice',
            message: frame.method,
            vendorKind: frame.method,
            mcpServers: [...state.mcpServers.values()]
          }
        })
      }
      if (
        frame.id === undefined &&
        typeof p['threadId'] === 'string' &&
        state.thread !== null &&
        p['threadId'] !== state.thread &&
        frame.method !== 'turn/started' &&
        frame.method !== 'turn/completed' &&
        frame.method !== 'thread/tokenUsage/updated' &&
        !(
          helperId !== undefined &&
          [
            'item/started',
            'item/completed',
            'item/commandExecution/outputDelta',
            'item/agentMessage/delta',
            'item/reasoning/summaryTextDelta',
            'item/reasoning/textDelta'
          ].includes(frame.method ?? '')
        )
      ) {
        continue
      }
      if (
        frame.method === 'mcpServer/startupStatus/updated' &&
        p['status'] === 'failed' &&
        typeof p['name'] === 'string' &&
        !state.mcpFailures.has(p['name'])
      ) {
        state.mcpFailures.add(p['name'])
        const reason =
          typeof p['error'] === 'string' && p['error'].length > 0
            ? p['error']
            : p['failureReason'] === 'reauthenticationRequired'
              ? 'it needs to sign in again'
              : 'it failed'
        const message = `An MCP server, "${p['name']}", failed to start: ${reason}`
        out.push({
          type: 'event',
          key: sourceKey({
            anchor,
            kind: 'mcp-startup-failed',
            vendorId: p['name']
          }),
          event: {
            type: 'error',
            ...(state.turn === null ? {} : { turnId: state.turn }),
            message,
            retrying: false,
            failure: CodexFailure.toFailure(value, {
              sessionId: state.sessionId,
              message,
              raw: value as JsonValue
            })
          }
        })
        continue
      }
      if (
        frame.method === 'thread/status/changed' &&
        p['threadId'] === state.thread &&
        p['status']?.type === 'systemError'
      ) {
        // Codex can send this before its structured error and failed completion.
        // Do not replace that failure with a generic one.
        if (state.turn !== null) continue
        const message =
          typeof p['status'].message === 'string' &&
          p['status'].message.length > 0
            ? p['status'].message
            : 'Codex reported a system error.'
        const failure = CodexFailure.toFailure(value, {
          kind: 'provider-unavailable',
          sessionId: state.sessionId,
          message,
          raw: value as JsonValue
        })
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'system-error' }),
          event: { type: 'error', message, retrying: false, failure }
        })
        continue
      }
      let responseMethod =
        frame.id === undefined ? undefined : state.rpc[JSON.stringify(frame.id)]
      if (
        typeof frame.id === 'string' &&
        state.terminalRequests[frame.id] !== undefined
      ) {
        const request = state.terminalRequests[frame.id]!
        const tool = state.toolItems[request.itemId]
        delete state.terminalRequests[frame.id]
        if (frame.error !== undefined && tool?.digest === undefined) {
          if (tool !== undefined) tool.stopFailed = true
          const failure = CodexFailure.toFailure(frame.error, {
            sessionId: state.sessionId,
            turnId: request.turnId
          })
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'terminal-stop-error',
              vendorId: request.itemId
            }),
            event: {
              type: 'error',
              turnId: request.turnId,
              message: failure.message,
              retrying: false,
              failure
            }
          })
        } else if (
          frame.error === undefined &&
          frame.result?.['terminated'] === false &&
          tool !== undefined &&
          tool.digest === undefined
        ) {
          tool.stopFailed = true
        } else if (
          frame.error === undefined &&
          frame.result?.['terminated'] === true &&
          tool !== undefined &&
          tool.digest === undefined
        ) {
          tool.digest = 'terminal-stopped'
          state.endedToolIds.add(request.itemId)
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'tool.completed',
              vendorId: request.itemId
            }),
            event: {
              type: 'tool.completed',
              turnId: request.turnId,
              toolCallId: request.itemId,
              itemId: request.itemId,
              output: '',
              status: 'stopped'
            }
          })
        }
        continue
      }
      if (
        frame.id !== undefined &&
        state.interruptRequests[JSON.stringify(frame.id)] !== undefined
      ) {
        const turnId = state.interruptRequests[JSON.stringify(frame.id)]
        delete state.interruptRequests[JSON.stringify(frame.id)]
        if (typeof turnId === 'string' && frame.error === undefined) {
          state.interruptedTurns.add(turnId)
          for (const [itemId, tool] of Object.entries(state.toolItems))
            if (tool.turnId === turnId) terminateStopped(turnId, itemId)
        }
      }
      if (
        typeof frame.id === 'string' &&
        frame.id === 'limits/read/0' &&
        responseMethod === 'account/rateLimits/read' &&
        !state.limitsReady
      ) {
        const read = accountRateLimitsSchema.safeParse(frame.result)
        if (frame.error !== undefined || !read.success) {
          if (
            frame.error !== null &&
            typeof frame.error === 'object' &&
            'message' in frame.error &&
            typeof frame.error.message === 'string'
          )
            out.push({
              type: 'event',
              key: sourceKey({ anchor, kind: 'error' }),
              event: {
                type: 'error',
                message: frame.error.message,
                retrying: false
              }
            })
          failedLimitsRead(anchor)
        } else {
          let held = mergeRateLimits(
            null,
            read.data,
            entry.stamp.wallMs,
            'full'
          )
          for (const pending of state.limitsPending)
            if (
              state.limitsSentSeq !== null &&
              pending.seq >= state.limitsSentSeq
            )
              held = mergeRateLimits(held, pending.body, pending.at, 'partial')
          state.limitsPending = []
          state.limitsReady = true
          if (held !== null) publishLimits(held, anchor)
        }
        continue
      }
      // The answer to a `read-resource` or `call-tool` read.
      const mcpRead = mcpReadOutput(frame, responseMethod, state.sessionId)
      if (mcpRead !== null) {
        delete state.rpc[JSON.stringify(frame.id)]
        out.push(mcpRead)
        continue
      }
      // A previous host could have recorded this reply before restarting.
      if (responseMethod === 'thread/delete') continue
      const rpcError =
        frame.error !== null &&
        typeof frame.error === 'object' &&
        !Array.isArray(frame.error)
          ? (frame.error as Record<string, unknown>)
          : null
      const rpcMessage =
        typeof rpcError?.['message'] === 'string' ? rpcError['message'] : ''
      const missing = {
        type: 'resume-status' as const,
        status: 'missing' as const,
        failure: CodexFailure.refusal('resume-target-missing', frame.error, {
          sessionId: state.sessionId,
          kind: 'conversation-missing'
        })
      }
      const archived = /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(
        rpcMessage
      )
      const recovery = state.recovery
      const recoveryId = recovery
        ? `recovery/${recovery.commandId ?? 'startup'}/${recovery.stage === 'resume' && recovery.unarchived ? 'resume-after-unarchive' : recovery.stage}`
        : null
      if (recovery && frame.id === recoveryId) {
        if (frame.error !== undefined) {
          if (recovery.stage === 'resume' && archived && !recovery.unarchived) {
            recovery.unarchived = true
            recovery.stage = 'unarchive'
            out.push(
              send(
                `recovery/${recovery.commandId ?? 'startup'}/unarchive`,
                'thread/unarchive',
                { threadId: recovery.resume.params?.['threadId'] }
              )
            )
            continue
          }
          state.recovery = null
          if (
            recovery.commandId !== null &&
            recovery.stage === 'resume' &&
            missingResume(rpcError)
          ) {
            out.push({
              ...missing,
              promptNotStarted: recovery.commandId
            })
          }
          if (recovery.commandId === null) {
            if (recovery.stage === 'resume' && missingResume(rpcError)) {
              out.push(missing)
              continue
            }
            out.push({
              type: 'problem',
              failure: CodexFailure.refusal(
                'codex-startup-failed',
                frame.error,
                {
                  sessionId: state.sessionId,
                  at: entry.stamp.wallMs
                }
              ),
              options: ['restart-agent']
            })
            continue
          }
          state.retriedPrompts.add(recovery.commandId)
          frame = { ...frame, id: `command/${recovery.commandId}/0` }
          responseMethod = 'turn/start'
        } else if (recovery.stage === 'unarchive') {
          recovery.stage = 'resume'
          out.push(
            send(
              `recovery/${recovery.commandId ?? 'startup'}/resume-after-unarchive`,
              'thread/resume',
              recovery.resume.params
            )
          )
          continue
        } else if (
          frame.result?.['thread']?.id !== recovery.resume.params?.['threadId']
        ) {
          state.recovery = null
          if (recovery.commandId === null) {
            out.push({
              type: 'problem',
              failure: {
                code: 'resume-mismatch',
                message: 'Codex resumed a different thread.'
              },
              options: ['restart-agent']
            })
            continue
          }
          state.retriedPrompts.add(recovery.commandId)
          frame = {
            ...frame,
            id: `command/${recovery.commandId}/0`,
            error: { message: 'Codex resumed a different thread.' }
          }
          responseMethod = 'turn/start'
        } else if (recovery.prompt && recovery.commandId !== null) {
          state.recovery = null
          state.retriedPrompts.add(recovery.commandId)
          out.push({
            type: 'send',
            actionId: `recovery/${recovery.commandId}/turn`,
            connection: stdio,
            bytes: bytes(recovery.prompt)
          })
          continue
        } else {
          state.recovery = null
        }
      }
      if (
        frame.error !== undefined &&
        (responseMethod === 'thread/resume' ||
          (frame.id === 'thread' && state.startup === 'resume')) &&
        missingResume(rpcError)
      ) {
        out.push(missing)
        continue
      }
      if (
        frame.error !== undefined &&
        responseMethod === 'thread/resume' &&
        archived &&
        !state.recovery
      ) {
        const resume =
          frame.id === undefined
            ? undefined
            : state.rpcFrames[JSON.stringify(frame.id)]
        if (resume && typeof resume.params?.['threadId'] === 'string') {
          state.recovery = {
            commandId: null,
            prompt: null,
            resume,
            stage: 'unarchive',
            unarchived: true
          }
          out.push(
            send('recovery/startup/unarchive', 'thread/unarchive', {
              threadId: resume.params['threadId']
            })
          )
          continue
        }
      }
      // Codex's answer to a goal call: the goal it now has, none after a
      // clear, or its refusal.
      if (
        typeof frame.id === 'string' &&
        frame.id.startsWith('command/') &&
        frame.id.endsWith('/0') &&
        frame.method === undefined &&
        (responseMethod === 'thread/goal/set' ||
          responseMethod === 'thread/goal/clear')
      ) {
        delete state.rpc[JSON.stringify(frame.id)]
        const commandId = frame.id.slice('command/'.length, -'/0'.length)
        // The goal call the agent was started with: the thread resumes now.
        const before = state.beforeResume
        if (before?.commandId === commandId && before.thread !== null) {
          out.push(startThread(state, before.thread))
          state.beforeResume = null
        }
        out.push({
          type: 'goal-result',
          commandId,
          result:
            frame.error !== undefined
              ? {
                  refused: CodexFailure.refusal(
                    'codex-goal-refused',
                    frame.error,
                    {
                      kind: 'invalid-request',
                      sessionId: state.sessionId
                    }
                  )
                }
              : {
                  goal:
                    responseMethod === 'thread/goal/set'
                      ? codexGoal(frame.result?.['goal'])
                      : null,
                  turnId: null
                }
        })
        continue
      }
      // Codex refused the compaction: the attempt ends here, in its words.
      if (
        state.compact !== null &&
        frame.id === `command/${state.compact.commandId}/0` &&
        frame.method === undefined &&
        frame.error !== undefined
      ) {
        const attemptId = sourceKey({ anchor, kind: 'compaction.attempt' })
        const asked = {
          commandId: state.compact.commandId,
          trigger: 'manual' as const
        }
        state.compact = null
        out.push(
          {
            type: 'event',
            key: sourceKey({ anchor, kind: 'compaction.started' }),
            event: { type: 'compaction.started', attemptId, ...asked }
          },
          {
            type: 'event',
            key: sourceKey({ anchor, kind: 'compaction.finished' }),
            event: {
              type: 'compaction.finished',
              attemptId,
              outcome: 'failed',
              message: rpcMessage.length > 0 ? rpcMessage : null,
              ...asked
            }
          }
        )
        continue
      }
      if (
        typeof frame.id === 'string' &&
        frame.id.startsWith('command/') &&
        frame.id.endsWith('/0') &&
        responseMethod === 'turn/start' &&
        rpcError?.['code'] === -32600 &&
        rpcMessage.toLowerCase().includes('thread not found')
      ) {
        const commandId = frame.id.slice('command/'.length, -'/0'.length)
        const prompt = state.rpcFrames[JSON.stringify(frame.id)]
        if (
          !state.recovery &&
          !state.retriedPrompts.has(commandId) &&
          prompt &&
          state.thread
        ) {
          const resume: Frame = {
            method: 'thread/resume',
            params: threadConfig(state, state.thread)
          }
          state.recovery = {
            commandId,
            prompt,
            resume,
            stage: 'resume',
            unarchived: false
          }
          out.push(
            send(`recovery/${commandId}/resume`, 'thread/resume', resume.params)
          )
          continue
        }
      }
      if (
        typeof frame.id === 'string' &&
        frame.id.startsWith('command/') &&
        frame.id.endsWith('/0')
      ) {
        const commandId = frame.id.slice('command/'.length, -'/0'.length)
        const answer = state.asyncAnswers[commandId]
        if (
          frame.method === undefined &&
          answer &&
          (responseMethod === 'turn/steer' || responseMethod === 'turn/start')
        ) {
          const id = answer.request
          const pending = state.pending[id]
          delete state.asyncAnswers[commandId]
          if (frame.error !== undefined) {
            out.push({
              type: 'reply-disposition',
              request: id as RequestId,
              commandId,
              status: 'rejected',
              failure: CodexFailure.refusal(
                'codex-answer-rejected',
                frame.error,
                { sessionId: state.sessionId }
              )
            })
            state.pendingPromptReplies.delete(commandId)
            continue
          }
          const answerTurn = frame.result?.['turn']?.id
          if (
            responseMethod === 'turn/start' &&
            typeof answerTurn === 'string'
          ) {
            const ended =
              state.previousTurn === answerTurn ||
              (state.unattributedTurns.has(answerTurn) &&
                state.turn !== answerTurn)
            if (!ended) state.turn = answerTurn
            out.push({
              type: 'turn-started',
              turnId: answerTurn,
              commandId,
              ...(ended ? { attributionOnly: true } : {})
            })
          }
          if (pending?.asyncQuestion) {
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'question.answered',
                vendorId: id
              }),
              event: {
                type: 'question.answered',
                questionId: pending.asyncQuestion.questionId,
                answers: answer.answers ?? {},
                text: answer.text,
                turnId: pending.turn
              }
            })
            out.push({
              type: 'request-closed',
              request: id as RequestId,
              how: 'answered'
            })
            delete state.pending[id]
          }
          out.push({
            type: 'reply-disposition',
            request: id as RequestId,
            commandId,
            status: 'accepted'
          })
        }
        if (
          frame.method === undefined &&
          state.pendingPromptReplies.delete(commandId)
        ) {
          delete state.rpcFrames[JSON.stringify(frame.id)]
          state.retriedPrompts.delete(commandId)
          if (
            frame.error !== undefined &&
            state.continuing?.commandId === commandId
          ) {
            // A refused continue is no turn: the call gets Codex's reason.
            state.continuing = null
            out.push({
              type: 'prompt-rejected',
              commandId,
              failure: CodexFailure.refusal(
                'codex-continue-rejected',
                frame.error,
                { sessionId: state.sessionId }
              )
            })
          } else if (frame.error !== undefined) {
            const turnId = `${rejectedTurnPrefix}${createHash('sha256').update(commandId).digest('hex')}`
            const failure = CodexFailure.toFailure(frame.error, {
              at: entry.stamp.wallMs,
              sessionId: state.sessionId,
              turnId,
              ...(missingResume(rpcError)
                ? { kind: 'conversation-missing' }
                : {}),
              ...(frame.error === null
                ? { message: 'Codex rejected the prompt.' }
                : {})
            })
            out.push({ type: 'turn-started', turnId, commandId })
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'turn.started',
                vendorId: turnId
              }),
              event: { type: 'turn.started', turnId }
            })
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'turn.completed',
                vendorId: turnId
              }),
              event: {
                type: 'turn.completed',
                turnId,
                outcome: 'failed',
                error: failure.message,
                failure
              }
            })
            out.push({ type: 'turn-ended', turnId, settled: false })
          }
          const turnId = frame.result?.['turn']?.id
          if (typeof turnId === 'string') {
            const unattributed = state.unattributedTurns.delete(turnId)
            if (
              frame.error === undefined &&
              frame.result?.['turn']?.status === 'inProgress'
            )
              confirmPrompt(out, anchor, commandId, turnId, value as JsonValue)
            else if (frame.error === undefined && unattributed)
              confirmPrompt(out, anchor, commandId, turnId, {
                method: 'turn/started',
                turnId
              })
            if (
              state.turn === turnId ||
              state.previousTurn === turnId ||
              unattributed
            )
              out.push({
                type: 'turn-started',
                turnId,
                commandId,
                attributionOnly: true
              })
            else state.promptTurns[turnId] = commandId
          }
          if (state.pendingPromptReplies.size === 0)
            state.unattributedTurns.clear()
        }
        if (responseMethod === 'turn/steer') {
          if (frame.error === undefined) {
            const steer = state.steers[commandId]
            if (steer !== undefined) steer.accepted = true
            out.push({ type: 'steer-result', commandId, outcome: 'accepted' })
          } else {
            out.push({
              type: 'steer-unknown',
              commandId,
              failure: {
                code: 'steer-outcome-unknown',
                message:
                  rpcMessage ||
                  'Codex did not confirm whether the steer was delivered.',
                raw: frame.error as JsonValue
              }
            })
          }
        }
      }
      if (
        responseMethod === 'thread/fork' &&
        typeof frame.id === 'string' &&
        frame.id.startsWith('command/') &&
        frame.id.endsWith('/0')
      ) {
        const commandId = frame.id.slice('command/'.length, -'/0'.length)
        const forked = frame.result?.['thread']?.id
        out.push({
          type: 'fork-result',
          commandId,
          result:
            frame.error !== undefined ||
            typeof forked !== 'string' ||
            forked.length === 0 ||
            forked === state.thread
              ? {
                  refused: CodexFailure.refusal('fork-failed', frame.error, {
                    sessionId: state.sessionId,
                    at: entry.stamp.wallMs,
                    ...(frame.error === undefined
                      ? { message: 'Codex did not create a forked thread.' }
                      : {})
                  })
                }
              : {
                  resume: handleOf(forked, frame.result?.['thread']?.ephemeral)
                }
        })
        continue
      }
      if (
        frame.error !== undefined &&
        (frame.id === 'initialize' ||
          frame.id === 'thread' ||
          responseMethod === 'initialize' ||
          responseMethod === 'thread/start' ||
          responseMethod === 'thread/resume' ||
          responseMethod === 'thread/fork')
      ) {
        out.push({
          type: 'problem',
          failure: CodexFailure.refusal(
            responseMethod === 'thread/fork'
              ? 'fork-failed'
              : 'codex-startup-failed',
            frame.error,
            { sessionId: state.sessionId, at: entry.stamp.wallMs }
          ),
          options: ['restart-agent']
        })
        continue
      }
      const reportModel = (model: unknown): void => {
        const requested = state.settings['model']
        if (
          typeof model !== 'string' ||
          model.length === 0 ||
          model === requested
        )
          return
        state.settings = { ...state.settings, model }
        const settings = (state.settings['settings'] ?? {}) as Record<
          string,
          string | boolean
        >
        out.push({
          type: 'settings-result',
          result: { kind: 'applied', reported: { model, settings } }
        })
        if (typeof requested === 'string')
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'session.selection' }),
            event: {
              type: 'session.selection',
              model,
              settings,
              contextWindow: null,
              previousContext: null
            }
          })
      }
      if (
        frame.id === 'hyper/person-config' ||
        frame.id === 'hyper/live-tools-config'
      ) {
        // Codex gives null for an unset key. A failed read leaves it unset.
        const summary = frame.result?.['config']?.model_reasoning_summary
        state.personSummary = typeof summary === 'string' ? summary : null
      }
      if (
        frame.id === 'hyper/live-tools-config' &&
        state.socketServer.length > 0 &&
        state.rpc[JSON.stringify('thread')] === undefined
      ) {
        const value = frame.result?.['config']?.features?.mcp_tool_list_changed
        const supplied = (state.settings['config'] ?? {}) as Record<
          string,
          unknown
        >
        const enabled =
          frame.error === undefined &&
          frame.result?.['config'] != null &&
          value !== false &&
          supplied['features.mcp_tool_list_changed'] !== false &&
          (supplied['features'] as Record<string, unknown> | undefined)?.[
            'mcp_tool_list_changed'
          ] !== false
        out.push(startThreadOrGoal(state, enabled))
      }
      if (!isOut && state.thread !== null) {
        // Codex's queue changed (it says no more): list it to see how.
        if (
          frame.method === 'thread/queue/changed' &&
          p['threadId'] === state.thread
        )
          out.push(
            send(`hyper/queue-list/${entry.stamp.seq}`, 'thread/queue/list', {
              threadId: state.thread
            })
          )
        // Codex's goal: whether a turn it starts with no message is the goal's.
        if (
          frame.method === 'thread/goal/updated' &&
          p['threadId'] === state.thread
        )
          state.goalActive = p['goal']?.status === 'active'
        if (
          frame.method === 'thread/goal/cleared' &&
          p['threadId'] === state.thread
        )
          state.goalActive = false
        // The queue as Codex lists it now, against what it held before.
        if (
          typeof frame.id === 'string' &&
          frame.id.startsWith('hyper/queue-list/') &&
          frame.error === undefined &&
          Array.isArray(frame.result?.['data'])
        ) {
          const listed = frame.result['data'] as any[]
          const seen = new Set<string>()
          listed.forEach((item, position) => {
            if (typeof item?.id !== 'string') return
            seen.add(item.id)
            const text = queuedText(item.input)
            const known = state.heldQueue[item.id]
            if (known?.text === text && known.position === position) return
            state.heldQueue[item.id] = {
              clientId:
                typeof item.clientUserMessageId === 'string'
                  ? item.clientUserMessageId
                  : '',
              text,
              position
            }
            workEvent(anchor, {
              type: 'work.changed',
              work: queuedWork(item, position)
            })
          })
          for (const id of Object.keys(state.heldQueue)) {
            if (seen.has(id) || state.queueRemovals.includes(id)) continue
            if (state.cancelledWork.includes(id)) {
              delete state.heldQueue[id]
              state.cancelledWork = state.cancelledWork.filter(
                other => other !== id
              )
              workEvent(anchor, {
                type: 'work.ended',
                workId: id,
                state: 'cancelled',
                raw: frame.result as JsonValue
              })
            }
            // Codex drops a queued item from its list as it starts it, just
            // before the turn's start reaches us: the next turn's user message
            // says whether it was this one; else it was removed.
            else state.queueRemovals.push(id)
          }
        }
        // Running commands of an ended turn, as Codex's terminal list names them.
        if (
          typeof frame.id === 'string' &&
          frame.id.startsWith('hyper/terminals-turn/') &&
          frame.error === undefined &&
          Array.isArray(frame.result?.['data'])
        )
          for (const terminal of frame.result['data'] as any[]) {
            const tool =
              typeof terminal?.itemId === 'string'
                ? state.toolItems[terminal.itemId]
                : undefined
            if (
              tool === undefined ||
              typeof terminal.processId !== 'string' ||
              !tool.command ||
              tool.digest !== undefined ||
              state.heldTasks[terminal.processId] !== undefined
            )
              continue
            tool.processId = terminal.processId
            const held = {
              itemId: terminal.itemId as string,
              turnId: tool.turnId,
              item: tool.item ?? null
            }
            state.heldTasks[terminal.processId] = held
            workEvent(anchor, {
              type: 'work.changed',
              work: taskWork(terminal.processId, held)
            })
          }
        // After a restart: a held terminal Codex no longer lists has ended.
        if (
          typeof frame.id === 'string' &&
          frame.id.startsWith('hyper/terminals-list/') &&
          frame.error === undefined &&
          Array.isArray(frame.result?.['data'])
        ) {
          const running = new Set(
            (frame.result['data'] as any[]).map(terminal => terminal?.processId)
          )
          for (const processId of Object.keys(state.heldTasks)) {
            if (running.has(processId)) continue
            delete state.heldTasks[processId]
            workEvent(anchor, {
              type: 'work.ended',
              workId: processId,
              state: 'failed',
              raw: frame.result as JsonValue
            })
          }
        }
        // Codex's answers to a held-work request.
        if (
          typeof frame.id === 'string' &&
          frame.id.startsWith('work/') &&
          (frame.result !== undefined || frame.error !== undefined)
        ) {
          const cut = frame.id.lastIndexOf('/')
          const commandId = frame.id.slice(0, cut)
          const part = frame.id.slice(cut + 1)
          const parts = state.workRequests[commandId]
          const asked = state.cancelAsked[frame.id]
          if (asked !== undefined) {
            delete state.cancelAsked[frame.id]
            if (
              frame.result?.['terminated'] === true ||
              frame.result?.['deleted'] === true
            )
              state.cancelledWork.push(asked)
          }
          if (parts !== undefined) {
            parts[part] =
              frame.error !== undefined
                ? { error: (frame.error ?? null) as JsonValue }
                : ((frame.result ?? null) as JsonValue)
            const answers = Object.entries(parts)
            if (answers.every(([, answer]) => answer !== null)) {
              delete state.workRequests[commandId]
              out.push({
                type: 'work-result',
                commandId,
                result: workResultOf(
                  answers as [string, JsonValue][],
                  state.toolItems
                )
              })
            }
          }
        }
      }
      if (
        typeof frame.id === 'string' &&
        frame.id.startsWith('hyper/live-tools-confirm/') &&
        frame.error === undefined &&
        Array.isArray(frame.result?.['data'])
      ) {
        if (
          frame.result['data'].some(
            (item: any) =>
              item?.name === 'mcp_tool_list_changed' && item.enabled === true
          )
        )
          state.liveTools = true
        else if (
          typeof frame.result['nextCursor'] === 'string' &&
          frame.result['nextCursor'].length > 0
        ) {
          const cursor = frame.result['nextCursor']
          out.push(
            send(
              `hyper/live-tools-confirm/${encodeURIComponent(cursor)}`,
              'experimentalFeature/list',
              { cursor, threadId: state.thread }
            )
          )
        }
      }
      if (
        (frame.id === 'initialize' || responseMethod === 'initialize') &&
        frame.result !== undefined
      ) {
        out.push(notice('initialized', 'initialized'))
        out.push(send('limits/read/0', 'account/rateLimits/read', {}))
        // Codex is asked for its config only when this Hyper started the
        // agent (the mark on its `initialize`). A running agent an older
        // Hyper started is never written to here.
        if (state.socketServer.length > 0 && state.readsPersonConfig) {
          out.push(
            send('hyper/live-tools-config', 'config/read', {
              cwd: state.settings['folder'],
              includeLayers: false
            })
          )
        } else {
          // The person's own reasoning summary setting. The thread does not
          // wait for the answer.
          if (state.readsPersonConfig)
            out.push(
              send('hyper/person-config', 'config/read', {
                cwd: state.settings['folder'],
                includeLayers: false
              })
            )
          out.push(startThreadOrGoal(state, false))
        }
      } else if (
        (frame.id === 'thread' ||
          responseMethod === 'thread/start' ||
          responseMethod === 'thread/resume') &&
        frame.result?.['thread']?.id !== undefined
      ) {
        const returned = String(frame.result['thread'].id)
        if (
          state.startup === 'fork' &&
          (returned.length === 0 || returned === state.forkSource)
        ) {
          out.push({
            type: 'problem',
            failure: {
              code: 'fork-failed',
              message: 'Codex did not create a distinct forked thread.'
            },
            options: ['restart-agent']
          })
          continue
        }
        if (state.resume !== null && returned !== state.resume) {
          out.push({
            type: 'problem',
            failure: {
              code: 'resume-mismatch',
              message: 'Codex resumed a different thread.'
            },
            options: ['restart-agent']
          })
          continue
        }
        state.thread = returned
        if (
          state.rpcFrames[JSON.stringify('thread')]?.params?.['config']?.[
            'features.mcp_tool_list_changed'
          ] === true
        ) {
          // The process-wide list can say disabled while the thread-scoped list says enabled.
          out.push(
            send('hyper/live-tools-confirm/', 'experimentalFeature/list', {
              threadId: returned
            })
          )
        }
        reportModel(frame.result['model'] ?? frame.result['thread'].model)
        out.push({
          type: 'vendor-session',
          resume: handleOf(state.thread, frame.result['thread'].ephemeral)
        })
        // A new app-server: learn what Codex holds now. Its queue persists;
        // terminals died with the app-server that ran them.
        out.push(
          send(`hyper/queue-list/${entry.stamp.seq}`, 'thread/queue/list', {
            threadId: returned
          }),
          ...(Object.keys(state.heldTasks).length === 0
            ? []
            : [
                send(
                  `hyper/terminals-list/${entry.stamp.seq}`,
                  'thread/backgroundTerminals/list',
                  { threadId: returned }
                )
              ])
        )
        if (state.startup === 'resume')
          out.push({
            type: 'resume-status',
            status: state.thread === state.resume ? 'confirmed' : 'missing'
          })
      } else if (
        frame.method === 'thread/started' &&
        typeof p['thread']?.id === 'string' &&
        state.startup !== 'fork' &&
        state.thread === null
      ) {
        state.thread = p['thread'].id
        reportModel(p['thread'].model)
        out.push({
          type: 'vendor-session',
          resume: { vendorSessionId: state.thread as string }
        })
      } else if (
        frame.method === 'thread/settings/updated' &&
        state.thread !== null &&
        p['threadId'] === state.thread
      ) {
        reportModel(p['threadSettings']?.model)
      } else if (
        frame.method === 'turn/started' &&
        typeof p['turn']?.id === 'string'
      ) {
        const turn = p['turn'].id as string
        const helper = state.thread !== null && p['threadId'] !== state.thread
        // `thread/compact/start` answers `{}`: the turn Codex starts next on
        // this thread is the compaction's.
        if (
          !helper &&
          state.compact !== null &&
          state.compact.turnId === null
        ) {
          state.compact.turnId = turn
          state.promptTurns[turn] = state.compact.commandId
        }
        const prompt = state.promptTurns[turn]
        // The first turn after a continue was written is the continued one.
        const continued =
          !helper &&
          state.continuing !== null &&
          (prompt === state.continuing.commandId ||
            (prompt === undefined &&
              state.pendingPromptReplies.has(state.continuing.commandId)))
            ? state.continuing
            : null
        if (continued !== null) state.continuing = null
        if (!helper && prompt !== undefined)
          confirmPrompt(out, anchor, prompt, turn, value as JsonValue)
        if (helper) {
          state.helpers.push(turn)
          if (typeof p['threadId'] === 'string')
            state.helperThreads[p['threadId']] = turn
        } else {
          state.turn = turn
          state.terminalError = null
          state.interruptReason = null
          if (state.usage[turn] === undefined)
            state.usage[turn] = withModel(
              null,
              typeof state.settings['model'] === 'string'
                ? state.settings['model']
                : ''
            )
        }
        if (!helper) {
          const vendor =
            state.promptTurns[turn] === undefined &&
            state.pendingPromptReplies.size === 0
          // Not cleared at turn end on purpose: only a userMessage naming this
          // turn id uses it, and the next turn/started replaces it.
          state.vendorTurn = vendor ? turn : null
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'turn.started', vendorId: turn }),
            event: {
              type: 'turn.started',
              turnId: turn,
              ...(continued !== null
                ? {
                    startedBy: {
                      kind: 'continue' as const,
                      turnId: continued.turnId
                    }
                  }
                : vendor
                  ? {
                      startedBy: {
                        kind: 'vendor' as const,
                        // Codex runs a queued message before its goal; with
                        // none queued and the goal active, the turn is the goal's.
                        ...(state.goalActive &&
                        Object.keys(state.heldQueue).length === 0
                          ? { cause: { what: 'goal' as const } }
                          : {})
                      }
                    }
                  : {})
            }
          })
        }
        // Only a successful RPC reply can link a notification to a prompt.
        if (
          !helper &&
          state.promptTurns[turn] === undefined &&
          state.pendingPromptReplies.size > 0
        )
          state.unattributedTurns.add(turn)
        out.push({
          type: 'turn-started',
          turnId: turn,
          ...(state.promptTurns[turn] === undefined
            ? {}
            : { commandId: state.promptTurns[turn] }),
          ...(helper ? { helper: true as const } : {})
        })
        delete state.promptTurns[turn]
      } else if (frame.method === 'account/rateLimits/updated') {
        const parsed = accountRateLimitsSchema.safeParse(p)
        if (parsed.success) {
          if (!state.limitsReady) {
            state.limitsPending.push({
              body: parsed.data,
              seq: entry.stamp.seq,
              at: entry.stamp.wallMs
            })
          } else {
            const held = mergeRateLimits(
              state.limits,
              parsed.data,
              entry.stamp.wallMs,
              'partial'
            )
            if (held !== null && held !== state.limits)
              publishLimits(held, anchor)
          }
        } else
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'error' }),
            event: {
              type: 'error',
              ...(state.turn === null ? {} : { turnId: state.turn }),
              message: 'Codex sent limits that could not be read.',
              retrying: false
            }
          })
      } else if (
        frame.method === 'error' ||
        frame.method === 'modelProvider/authRecoveryStarted' ||
        frame.method === 'modelProvider/authRecoveryCompleted'
      ) {
        const notification = codexNotificationSchema.safeParse({
          method: frame.method,
          params: p
        })
        if (
          notification.success &&
          (notification.data.method === 'error' ||
            notification.data.method === 'modelProvider/authRecoveryStarted' ||
            notification.data.method === 'modelProvider/authRecoveryCompleted')
        ) {
          const data = notification.data
          const retrying =
            data.method === 'error'
              ? data.params.willRetry
              : data.method === 'modelProvider/authRecoveryStarted'
          if (
            data.method === 'error' &&
            data.params.turnId === state.turn &&
            !retrying
          ) {
            state.terminalError = data.params.error
            continue
          }
          const message =
            data.method === 'error'
              ? data.params.error.message
              : data.params.message ||
                (retrying
                  ? 'Codex is recovering its sign-in.'
                  : 'Codex finished recovering its sign-in.')
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'error',
              vendorId: data.params.turnId
            }),
            event: {
              type: 'error',
              turnId: data.params.turnId,
              message: visibleError(message),
              retrying
            }
          })
        }
      } else if (
        frame.method === 'thread/tokenUsage/updated' &&
        typeof p['threadId'] === 'string'
      ) {
        const child = p['threadId'] !== state.thread
        const turn = child
          ? (state.helperParents[p['threadId']] ?? null)
          : p['turnId']
        // During a compaction Codex recomputes the context and sends it as
        // `last.totalTokens` on the compaction's turn, just before the item ends.
        if (
          !child &&
          state.compactionAttempt !== null &&
          turn === state.compactionTurn
        ) {
          const usage = threadTokenUsageBodySchema.safeParse(p['tokenUsage'])
          if (usage.success)
            state.compactionTokensAfter = usage.data.last.totalTokens
        }
        if (
          typeof turn === 'string' &&
          (state.turn === turn ||
            state.previousTurn === turn ||
            state.usage[turn] !== undefined)
        ) {
          projectUsage(
            turn,
            child ? p['threadId'] : null,
            p['tokenUsage'] as JsonValue,
            anchor
          )
        } else if (
          child &&
          state.turn !== null &&
          threadTokenUsageBodySchema.safeParse(p['tokenUsage']).success
        ) {
          state.heldUsage.push({
            thread: p['threadId'],
            usage: p['tokenUsage'] as JsonValue,
            anchor
          })
        }
      } else if (
        frame.method === 'model/rerouted' &&
        typeof p['turnId'] === 'string' &&
        typeof p['toModel'] === 'string' &&
        (state.turn === p['turnId'] || state.usage[p['turnId']] !== undefined)
      ) {
        const previous = state.usage[p['turnId']]
        const usage = withModel(previous ?? null, p['toModel'])
        state.usage[p['turnId']] = usage
        if (previous?.model !== usage.model) {
          const missing = (state.awaitingHelpers[p['turnId']]?.length ?? 0) > 0
          const tokens = missing ? incompleteTokens(usage.tokens) : usage.tokens
          const cost = missing ? null : usagePrice(usage)
          const { byModel } = usageByModel({
            missing,
            tokens: usage.tokens,
            cost,
            models: usage.models
          })
          if (!isUsageEmpty({ tokens, cost }))
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'usage',
                vendorId: p['turnId']
              }),
              event: {
                type: 'usage',
                turnId: p['turnId'],
                model: p['toModel'],
                tokens,
                cost,
                context: usage.context,
                ...(byModel === undefined ? {} : { byModel })
              }
            })
        }
        if (
          state.turn === p['turnId'] &&
          typeof p['fromModel'] === 'string' &&
          p['fromModel'].length > 0
        )
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'notice', vendorId: p['turnId'] }),
            event: {
              type: 'notice',
              turnId: p['turnId'],
              message: `Rerouted from ${p['fromModel']} to ${p['toModel']}.`
            }
          })
      } else if (
        frame.method === 'turn/completed' &&
        typeof p['turn']?.id === 'string'
      ) {
        const turn = p['turn'].id as string
        out.push(...ToolSocket.endTurn(state.socket, turn))
        const completion = codexNotificationSchema.safeParse({
          method: 'turn/completed',
          params: p
        })
        const completionError =
          completion.success && completion.data.method === 'turn/completed'
            ? completion.data.params.turn.error
            : null
        const helperTurn = state.helpers.includes(turn)
        for (const [id, pending] of Object.entries(state.pending))
          if (
            pending.turn === turn &&
            (pending.method !== 'async-agent-question' ||
              p['turn'].status !== 'completed' ||
              state.interruptReason !== null)
          ) {
            out.push({
              type: 'request-closed',
              request: id as RequestId,
              how: 'turn-ended'
            })
            delete state.pending[id]
          }
        const status = p['turn'].status
        const outcome =
          state.turn === turn && state.interruptReason === 'stop'
            ? 'stopped'
            : status === 'interrupted'
              ? 'interrupted'
              : status === 'failed'
                ? 'failed'
                : 'completed'
        const items = p['turn'].items
        const last = Array.isArray(items) ? items.at(-1) : undefined
        const answer =
          typeof last?.id === 'string'
            ? state.textItems.get(last.id)
            : undefined
        finishOpenText(
          anchor,
          turn,
          outcome === 'completed' &&
            answer?.kind === 'text' &&
            answer.completed &&
            answer.turnId === turn
            ? last?.id
            : undefined
        )
        if (state.turn === turn && outcome !== 'failed')
          flushTerminalError(anchor)
        if (state.turn === turn) {
          state.compactionAttempt = null
          state.compactionTurn = null
          state.compactionTokensAfter = null
          state.heldUsage = []
          for (const helperId of state.openHelpers)
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'helper.completed',
                vendorId: helperId
              }),
              event: {
                type: 'helper.completed',
                helperId,
                outcome: outcome === 'interrupted' ? 'stopped' : outcome,
                turnId: turn
              }
            })
          state.openHelpers = []
          for (const [toolId, tool] of Object.entries(state.toolItems))
            if (
              tool.turnId === turn &&
              tool.digest === undefined &&
              !tool.command
            ) {
              tool.digest = 'turn-ended'
              // The activity's close is final. Keep its ID across a checkpoint
              // so a later Codex frame stays raw without reopening the tool.
              if (tool.nativeActivity) state.endedToolIds.add(toolId)
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'tool.completed',
                  vendorId: toolId
                }),
                event: {
                  type: 'tool.completed',
                  turnId: turn,
                  toolCallId: toolId,
                  itemId: toolId,
                  output: tool.output,
                  ...(tool.durationMs === undefined
                    ? {}
                    : { durationMs: tool.durationMs }),
                  status: state.interruptReason === null ? 'failed' : 'stopped'
                }
              })
            }
        }
        if (state.turn === turn) {
          // A command still running when its turn ends is a background
          // terminal: Codex keeps it and reports its end later.
          let unnamed = false
          for (const [toolId, tool] of Object.entries(state.toolItems))
            if (
              tool.turnId === turn &&
              tool.command &&
              tool.digest === undefined
            )
              if (tool.processId === undefined) unnamed = true
              else if (state.heldTasks[tool.processId] === undefined) {
                const held = {
                  itemId: toolId,
                  turnId: turn,
                  item: tool.item ?? null
                }
                state.heldTasks[tool.processId] = held
                workEvent(anchor, {
                  type: 'work.changed',
                  work: taskWork(tool.processId, held)
                })
              }
          // Codex didn't name a running command's process (it does not when
          // the command waited for an approval): its terminal list does.
          if (unnamed && state.thread !== null)
            out.push(
              send(
                `hyper/terminals-turn/${entry.stamp.seq}`,
                'thread/backgroundTerminals/list',
                { threadId: state.thread }
              )
            )
          // A queued item that left Codex's list during this turn without
          // starting it was removed: deleted, not run.
          for (const workId of state.queueRemovals) {
            delete state.heldQueue[workId]
            workEvent(anchor, {
              type: 'work.ended',
              workId,
              state: 'cancelled',
              raw: { removedFromQueue: workId }
            })
          }
          state.queueRemovals = []
        }
        const cause = state.turnCauses[turn]
        delete state.turnCauses[turn]
        if (!helperTurn)
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'turn.completed',
              vendorId: turn
            }),
            event: {
              type: 'turn.completed',
              turnId: turn,
              outcome,
              ...(cause === undefined ? {} : { cause }),
              ...(outcome === 'failed'
                ? {
                    error: visibleError(
                      p['turn'].error?.message ||
                        state.terminalError?.message ||
                        'Codex failed the turn.'
                    ),
                    failure: CodexFailure.turn(
                      completionError ?? null,
                      state.terminalError,
                      {
                        sessionId: state.sessionId,
                        turnId: turn,
                        at: entry.stamp.wallMs
                      }
                    )
                  }
                : {})
            }
          })
        for (const [id, steer] of Object.entries(state.steers))
          if (steer.turnId === turn && !(steer.accepted && steer.stopped))
            delete state.steers[id]
        // The asked-for compaction is over when its turn is, compacted or
        // not: a prompt that waited for it goes out now.
        if (state.compact?.turnId === turn) state.compact = null
        if (state.turn === turn) {
          state.turn = null
          state.interruptReason = null
          state.terminalError = null
        }
        if (!state.helpers.includes(turn)) {
          if (state.pendingPromptReplies.size > 0)
            state.unattributedTurns.add(turn)
          state.previousTurn = turn
        }
        state.helpers = state.helpers.filter(id => id !== turn)
        for (const [thread, helperTurn] of Object.entries(state.helperThreads))
          if (helperTurn === turn) delete state.helperThreads[thread]
        if (
          state.turn === null &&
          state.helpers.length === 0 &&
          state.hostChange === null &&
          Object.keys(state.socket.calls).length === 0 &&
          entry.kind === 'bytes'
        ) {
          const keepTurns = new Set(Object.keys(state.usage).slice(-8))
          for (const [parent, helpers] of Object.entries(state.awaitingHelpers))
            if (helpers.length > 0) keepTurns.add(parent)
          for (const thread of Object.keys(state.helperThreads)) {
            const parent = state.helperParents[thread]
            if (parent !== undefined) keepTurns.add(parent)
          }
          const keptParents = Object.fromEntries(
            Object.entries(state.helperParents).filter(
              ([thread, parent]) =>
                keepTurns.has(parent) ||
                state.helperThreads[thread] !== undefined
            )
          )
          const keptTotals = Object.fromEntries(
            Object.entries(state.helperTotals).filter(
              ([thread]) => keptParents[thread] !== undefined
            )
          )
          const keptAwaiting = Object.fromEntries(
            Object.entries(state.awaitingHelpers).filter(([id]) =>
              keepTurns.has(id)
            )
          )
          const stoppedSteers = Object.fromEntries(
            Object.entries(state.steers).flatMap(([id, steer]) =>
              steer.accepted && steer.stopped && steer.turnId !== null
                ? [[id, steer.turnId]]
                : []
            )
          )
          out.push({
            type: 'turn-ended',
            turnId: turn,
            settled: true,
            body: {
              thread: state.thread,
              toolItems: Object.fromEntries(
                Object.entries(state.toolItems).flatMap(([id, tool]) =>
                  tool.command && tool.digest === undefined
                    ? [[id, { ...tool, output: '' }]]
                    : []
                )
              ),
              endedToolIds: [...state.endedToolIds],
              mcpFailures: [...state.mcpFailures],
              ...(state.mcpServers.size === 0
                ? {}
                : { mcpServers: [...state.mcpServers.values()] }),
              stoppedTurns: [...state.stoppedTurns],
              ...(Object.keys(stoppedSteers).length === 0
                ? {}
                : { stoppedSteers }),
              interruptedTurns: [...state.interruptedTurns],
              terminalRequests: structuredClone(state.terminalRequests),
              interruptRequests: { ...state.interruptRequests },
              socket: {
                ...structuredClone(state.socket),
                selected: {
                  ...(state.socket.selected ?? state.declaredTools),
                  tools: (
                    state.socket.selected ?? state.declaredTools
                  ).tools.map(tool => ({ ...tool }))
                }
              },
              socketItems: [...state.socketItems],
              liveTools: state.liveTools,
              ...(state.personSummary === null
                ? {}
                : { personSummary: state.personSummary }),
              settings: state.settings as Record<string, JsonValue>,
              planIds: state.planIds,
              ...(Object.keys(state.heldTasks).length === 0
                ? {}
                : { heldTasks: structuredClone(state.heldTasks) }),
              ...(Object.keys(state.heldQueue).length === 0
                ? {}
                : { heldQueue: structuredClone(state.heldQueue) }),
              ...(state.goalActive ? { goalActive: true } : {}),
              ...(state.textItems.size === 0
                ? {}
                : { textItems: [...state.textItems] }),
              ...(Object.keys(state.promptTurns).length === 0
                ? {}
                : { promptTurns: { ...state.promptTurns } }),
              ...(state.pendingPromptReplies.size === 0
                ? {}
                : {
                    pendingPromptReplies: [...state.pendingPromptReplies],
                    unattributedTurns: [...state.unattributedTurns]
                  }),
              helperTotals: keptTotals,
              helperParents: keptParents,
              heldHelperRequests:
                state.heldHelperRequests as unknown as JsonValue,
              awaitingHelpers: keptAwaiting,
              asyncAnswers: { ...state.asyncAnswers },
              asyncSeen: state.asyncSeen.slice(-32),
              asyncPending: Object.fromEntries(
                Object.entries(state.pending).flatMap(([id, pending]) =>
                  pending.method === 'async-agent-question' &&
                  typeof pending.id === 'string' &&
                  pending.asyncQuestion !== undefined
                    ? [
                        [
                          id,
                          {
                            id: pending.id,
                            turn: pending.turn,
                            thread: pending.thread,
                            question: pending.asyncQuestion
                          }
                        ]
                      ]
                    : []
                )
              ),
              ...(state.limits === null
                ? {}
                : { limitsSnapshot: state.limits as unknown as JsonValue }),
              limitsState: {
                ready: state.limitsReady,
                pending: state.limitsPending as unknown as JsonValue,
                sentSeq: state.limitsSentSeq
              },
              previousTurn: state.previousTurn ?? turn,
              previousUsages: Object.fromEntries(
                Object.entries(state.usage)
                  .filter(([id]) => keepTurns.has(id))
                  .map(([id, usage]) => [id, saveUsage(usage)])
              )
            },
            replayFrom
          })
        } else out.push({ type: 'turn-ended', turnId: turn, settled: false })
      } else if (
        frame.method === 'item/started' &&
        p['item']?.type === 'agentMessage'
      ) {
        const parsed = threadItemSchema.safeParse(p['item'])
        if (parsed.success && parsed.data.type === 'agentMessage')
          noteAgent(parsed.data)
      } else if (
        (frame.method === 'item/started' ||
          frame.method === 'item/completed') &&
        p['item']?.type === 'subAgentActivity' &&
        p['threadId'] === state.thread
      ) {
        const parsed = threadItemSchema.safeParse(p['item'])
        if (parsed.success && parsed.data.type === 'subAgentActivity') {
          const notice = subAgentNotice(parsed.data)
          if (
            notice?.type === 'helper.started' &&
            p['turnId'] === state.turn &&
            !state.openHelpers.includes(notice.helperId)
          ) {
            state.openHelpers.push(notice.helperId)
            state.helperParents[notice.helperId] = String(p['turnId'])
            releaseHelperRequests(notice.helperId)
            const awaiting = state.awaitingHelpers[String(p['turnId'])] ?? []
            if (
              !state.usage[String(p['turnId'])]?.childSeen.has(
                notice.helperId
              ) &&
              !awaiting.includes(notice.helperId)
            ) {
              state.awaitingHelpers[String(p['turnId'])] = [
                ...awaiting,
                notice.helperId
              ]
              publishUsage(String(p['turnId']), anchor)
            }
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'helper.started',
                vendorId: notice.helperId
              }),
              event: { ...notice, turnId: p['turnId'] }
            })
            const pending = state.heldUsage.filter(
              entry => entry.thread === notice.helperId
            )
            state.heldUsage = state.heldUsage.filter(
              entry => entry.thread !== notice.helperId
            )
            for (const entry of pending)
              projectUsage(
                String(p['turnId']),
                notice.helperId,
                entry.usage,
                entry.anchor
              )
          } else if (
            notice?.type === 'helper.completed' &&
            state.openHelpers.includes(notice.helperId)
          ) {
            state.openHelpers = state.openHelpers.filter(
              id => id !== notice.helperId
            )
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'helper.completed',
                vendorId: notice.helperId
              }),
              event: {
                ...notice,
                ...(state.turn === null ? {} : { turnId: state.turn })
              }
            })
          }
        }
      } else if (
        (frame.method === 'item/started' ||
          frame.method === 'item/completed') &&
        p['item']?.type === 'contextCompaction' &&
        p['threadId'] === state.thread
      ) {
        // The item names its own turn; fall back to the running turn only
        // when a frame lacks it.
        const itemTurn =
          typeof p['turnId'] === 'string' ? p['turnId'] : state.turn
        const requestedCompaction = () =>
          state.compact !== null &&
          itemTurn !== null &&
          state.compact.turnId === itemTurn
            ? { commandId: state.compact.commandId, trigger: 'manual' as const }
            : {}
        if (frame.method === 'item/started') {
          state.compactionAttempt ??= sourceKey({
            anchor,
            kind: 'compaction.attempt',
            vendorId: String(p['item'].id ?? '')
          })
          state.compactionTurn = itemTurn
          state.compactionTokensAfter = null
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'compaction.started' }),
            event: {
              type: 'compaction.started',
              attemptId: state.compactionAttempt,
              ...(itemTurn === null ? {} : { turnId: itemTurn }),
              ...requestedCompaction()
            }
          })
        } else if (state.compactionAttempt !== null) {
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'compaction.finished' }),
            event: {
              type: 'compaction.finished',
              attemptId: state.compactionAttempt,
              ...(itemTurn === null ? {} : { turnId: itemTurn }),
              outcome: 'completed',
              message: null,
              ...requestedCompaction(),
              ...(state.compactionTokensAfter === null
                ? {}
                : { tokensAfter: state.compactionTokensAfter })
            }
          })
          state.compactionAttempt = null
          state.compactionTurn = null
          state.compactionTokensAfter = null
        }
      } else if (
        (frame.method === 'item/started' ||
          frame.method === 'item/completed') &&
        (p['item']?.type === 'imageView' ||
          p['item']?.type === 'imageGeneration')
      ) {
        const parsed = threadItemSchema.safeParse(p['item'])
        if (
          parsed.success &&
          (parsed.data.type === 'imageView' ||
            parsed.data.type === 'imageGeneration')
        ) {
          const item = parsed.data
          const id = item.id
          let tracked = state.toolItems[id]
          const name = item.type
          const subject =
            item.type === 'imageView' && item.path.trim()
              ? item.path
              : undefined
          const input =
            item.type === 'imageView'
              ? item.path
              : item.revisedPrompt?.trim() || item.savedPath?.trim() || ''
          const start = () =>
            out.push({
              type: 'event',
              key: sourceKey({ anchor, kind: 'tool.started', vendorId: id }),
              event: {
                type: 'tool.started',
                toolCallId: id,
                itemId: id,
                name,
                kind: 'other',
                input,
                ...(subject === undefined ? {} : { subject }),
                turnId: p['turnId'],
                ...(helperId === undefined ? {} : { helperId })
              }
            })
          if (frame.method === 'item/started') {
            if (tracked === undefined) {
              state.toolItems[id] = {
                output: '',
                started: true,
                turnId: String(p['turnId'])
              }
              start()
            }
          } else {
            if (tracked === undefined) {
              tracked = {
                output: '',
                started: true,
                turnId: String(p['turnId'])
              }
              state.toolItems[id] = tracked
              start()
            }
            const image =
              item.type === 'imageView'
                ? viewedImage(item.path)
                : generatedImage(item)
            const status =
              item.type === 'imageView'
                ? 'completed'
                : (image as ReturnType<typeof generatedImage>).status
            const reference =
              item.type === 'imageView'
                ? image
                : status === 'completed'
                  ? (
                      image as Extract<
                        ReturnType<typeof generatedImage>,
                        { status: 'completed' }
                      >
                    ).image
                  : undefined
            // A fixed size however large the image's bytes are.
            const digest = createHash('sha256')
              .update(JSON.stringify({ status, reference, subject }))
              .digest('hex')
            if (tracked.digest !== digest) {
              tracked.digest = digest
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'tool.completed',
                  vendorId: id
                }),
                event: {
                  type: 'tool.completed',
                  toolCallId: id,
                  itemId: id,
                  output: '',
                  status,
                  ...(subject === undefined ? {} : { subject }),
                  ...(reference === undefined ? {} : { images: [reference] }),
                  turnId: p['turnId'],
                  ...(helperId === undefined ? {} : { helperId })
                }
              })
            }
          }
        }
      } else if (
        frame.method === 'item/started' &&
        p['item']?.type === 'fileChange' &&
        typeof p['item'].id === 'string'
      ) {
        const item = threadItemSchema.safeParse(p['item'])
        if (item.success && item.data.type === 'fileChange') {
          state.filePaths[item.data.id] = fileChangeApprovalPaths(item.data)
          projectTool(
            item.data,
            frame.method,
            String(p['turnId']),
            anchor,
            false,
            helperId
          )
        } else state.filePaths[p['item'].id] = null
      } else if (
        frame.id !== undefined &&
        (frame.method === 'item/commandExecution/requestApproval' ||
          frame.method === 'item/fileChange/requestApproval' ||
          frame.method === 'item/tool/requestUserInput' ||
          frame.method === 'item/tool/call' ||
          typeof frame.method === 'string')
      ) {
        if (
          frame.method === 'item/tool/call' &&
          !state.declaredTools.tools.some(tool => tool.name === p['tool'])
        ) {
          out.push({
            type: 'send',
            actionId: sourceKey({ anchor, kind: 'removed-host-tool' }),
            connection: stdio,
            bytes: bytes({
              id: frame.id,
              result: {
                success: false,
                errorMessage: 'The app does not provide this host tool.'
              }
            })
          })
          continue
        }
        const request = requestId({
          incarnation: context.incarnation,
          connection: stdio,
          vendorRequestId: frame.id,
          firstSeen: anchor
        })
        const turn = String(p['turnId'] ?? '')
        let approval: JsonValue | null = null
        let choices: Record<string, JsonValue> | undefined
        let question: AskEvent | undefined
        const parsedQuestion =
          frame.method === 'item/tool/requestUserInput'
            ? codexServerRequestSchema.safeParse({
                method: frame.method,
                params: p
              })
            : null
        const isQuestion =
          parsedQuestion?.success === true &&
          parsedQuestion.data.method === 'item/tool/requestUserInput' &&
          parsedQuestion.data.params.questions.length > 0
        if (isQuestion) {
          const parsed = codexServerRequestSchema.safeParse({
            method: frame.method,
            params: p
          })
          if (
            !parsed.success ||
            parsed.data.method !== 'item/tool/requestUserInput'
          ) {
            out.push({
              type: 'problem',
              failure: {
                code: 'codex-question-unsupported',
                message:
                  'Codex question requires supported durable answer handling.'
              },
              options: ['restart-agent']
            })
            continue
          }
          const [first, ...rest] =
            parsed.data.params.questions.map(userInputQuestion)
          if (first === undefined) continue
          question = {
            type: 'question',
            questionId: request,
            questions: [first, ...rest],
            request: value as JsonValue,
            turnId: turn
          }
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'question',
              vendorId: String(frame.id)
            }),
            event: question as Extract<
              import('../../events/schema.js').SessionEventInput,
              { type: 'question' }
            >
          })
        } else if (frame.method !== 'item/tool/call') {
          const mapped = mapApproval(frame.method, p)
          choices = mapped.results
          const paths =
            typeof p['itemId'] === 'string'
              ? state.filePaths[p['itemId']]
              : null
          const subject =
            frame.method === 'item/commandExecution/requestApproval' &&
            typeof p['command'] === 'string' &&
            p['command'].length > 0
              ? {
                  kind: 'command',
                  command: p['command'],
                  ...(typeof p['cwd'] === 'string' && p['cwd'].length > 0
                    ? { cwd: p['cwd'] }
                    : {})
                }
              : frame.method === 'item/fileChange/requestApproval' &&
                  paths &&
                  paths.length > 0
                ? { kind: 'file-change', paths }
                : { kind: 'other', title: frame.method }
          approval = {
            type: 'approval.requested',
            request: value as JsonValue,
            subject,
            choices: mapped.choices,
            ...(typeof p['reason'] === 'string' && p['reason'].length > 0
              ? { reason: p['reason'] }
              : {}),
            ...(typeof p['itemId'] === 'string' && p['itemId'].length > 0
              ? { toolCallId: p['itemId'] }
              : {})
          } as JsonValue
        }
        state.pending[request] = {
          id: frame.id,
          turn,
          thread: String(p['threadId']),
          method:
            frame.method === 'item/tool/requestUserInput' && !isQuestion
              ? 'unrecognized-request'
              : frame.method,
          ...(choices === undefined ? {} : { choices })
        }
        const origin = {
          turnId: turn === '' ? null : turn,
          helperId:
            typeof p['threadId'] === 'string' && p['threadId'] !== state.thread
              ? p['threadId']
              : null,
          caller: null
        }
        out.push({
          type: 'request-opened',
          request,
          what:
            isQuestion && question !== undefined
              ? { kind: 'question', origin, question }
              : frame.method === 'item/tool/call'
                ? {
                    kind: 'tool-call',
                    origin,
                    callId: String(p['callId']),
                    tool: String(p['tool']),
                    ...(() => {
                      const id = toolIdFor(
                        state.declaredTools.tools,
                        String(p['tool'])
                      )
                      return id === undefined ? {} : { toolId: id }
                    })(),
                    schemaVersion: 1,
                    input: (p['arguments'] ?? null) as JsonValue
                  }
                : { kind: 'approval', origin, subject: approval }
        })
      } else if (frame.method === 'serverRequest/resolved') {
        for (const [id, pending] of Object.entries(state.pending))
          if (pending.id === p['requestId']) {
            out.push({
              type: 'request-closed',
              request: id as RequestId,
              how: 'answered'
            })
            delete state.pending[id]
          }
      } else if (
        (frame.method === 'item/started' ||
          frame.method === 'item/completed') &&
        p['item']?.type === 'collabAgentToolCall' &&
        p['threadId'] === state.thread
      ) {
        const item = p['item']
        const id = String(item.id)
        const names = Array.isArray(item.receiverThreadIds)
          ? item.receiverThreadIds.filter(
              (value: unknown): value is string =>
                typeof value === 'string' && value.length > 0
            )
          : []
        if (frame.method === 'item/started')
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'tool.started', vendorId: id }),
            event: {
              type: 'tool.started',
              toolCallId: id,
              name: String(item.tool),
              kind: 'other',
              input: typeof item.prompt === 'string' ? item.prompt : '',
              turnId: p['turnId']
            }
          })
        for (const helperId of names)
          if (typeof p['turnId'] === 'string') {
            state.helperParents[helperId] = p['turnId']
            releaseHelperRequests(helperId)
            if (
              state.turn === p['turnId'] &&
              !state.usage[p['turnId']]?.childSeen.has(helperId)
            ) {
              const awaiting = state.awaitingHelpers[p['turnId']] ?? []
              if (!awaiting.includes(helperId)) {
                state.awaitingHelpers[p['turnId']] = [...awaiting, helperId]
                publishUsage(p['turnId'], anchor)
              }
            }
          }
        for (const helperId of names)
          if (!state.openHelpers.includes(helperId)) {
            state.openHelpers.push(helperId)
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'helper.started',
                vendorId: helperId
              }),
              event: {
                type: 'helper.started',
                helperId,
                name: String(item.tool),
                turnId: p['turnId']
              }
            })
            const pendingUsage = state.heldUsage.filter(
              entry => entry.thread === helperId
            )
            state.heldUsage = state.heldUsage.filter(
              entry => entry.thread !== helperId
            )
            if (state.turn !== null)
              for (const entry of pendingUsage)
                projectUsage(state.turn, helperId, entry.usage, entry.anchor)
          }
        if (frame.method === 'item/completed') {
          const status =
            item.status === 'completed'
              ? 'completed'
              : item.status === 'interrupted'
                ? 'stopped'
                : 'failed'
          if (
            item.tool === 'closeAgent' ||
            (item.tool === 'spawnAgent' && status !== 'completed')
          )
            for (const helperId of names)
              if (state.openHelpers.includes(helperId)) {
                state.openHelpers = state.openHelpers.filter(
                  value => value !== helperId
                )
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'helper.completed',
                    vendorId: helperId
                  }),
                  event: {
                    type: 'helper.completed',
                    helperId,
                    outcome: status,
                    turnId: p['turnId']
                  }
                })
              }
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'tool.completed', vendorId: id }),
            event: {
              type: 'tool.completed',
              toolCallId: id,
              output: '',
              status,
              turnId: p['turnId']
            }
          })
        }
      } else if (
        (frame.method === 'item/started' ||
          frame.method === 'item/completed') &&
        p['item']?.type === 'plan' &&
        p['threadId'] === state.thread &&
        typeof p['item'].id === 'string' &&
        typeof p['item'].text === 'string'
      ) {
        const item = p['item'].id as string
        const text = p['item'].text as string
        if (
          frame.method === 'item/completed' ||
          (text.length > 0 && state.plans[item] === undefined)
        ) {
          state.plans[item] = text
          plan(
            anchor,
            'prose',
            PlanId.prose(state.sessionId, null, item),
            String(p['turnId']),
            { text }
          )
        }
      } else if (
        frame.method === 'item/plan/delta' &&
        p['threadId'] === state.thread &&
        typeof p['itemId'] === 'string' &&
        typeof p['delta'] === 'string'
      ) {
        const item = p['itemId'] as string
        state.plans[item] = (state.plans[item] ?? '') + p['delta']
        plan(
          anchor,
          'prose',
          PlanId.prose(state.sessionId, null, item),
          String(p['turnId']),
          { text: state.plans[item] }
        )
      } else if (
        frame.method === 'turn/plan/updated' &&
        p['threadId'] === state.thread &&
        Array.isArray(p['plan'])
      ) {
        const steps = p['plan'].map(
          (step: { step: string; status: string }) => ({
            text: step.step,
            status: step.status === 'inProgress' ? 'in_progress' : step.status
          })
        )
        plan(
          anchor,
          'steps',
          PlanId.steps(state.sessionId, null),
          String(p['turnId']),
          {
            steps,
            ...(typeof p['explanation'] === 'string'
              ? { explanation: p['explanation'] }
              : {})
          }
        )
      } else if (
        frame.method === 'turn/diff/updated' &&
        p['threadId'] === state.thread &&
        typeof p['turnId'] === 'string' &&
        typeof p['diff'] === 'string'
      ) {
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'turn.diff', vendorId: p['turnId'] }),
          event: { type: 'turn.diff', turnId: p['turnId'], diff: p['diff'] }
        })
      } else if (
        frame.method === 'thread/goal/updated' &&
        p['threadId'] === (state.thread ?? state.resume)
      ) {
        const goal = codexGoal(p['goal'])
        if (goal !== null)
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'goal.updated' }),
            event: {
              type: 'goal.updated',
              turnId:
                typeof p['turnId'] === 'string' && p['turnId'].length > 0
                  ? p['turnId']
                  : null,
              goal
            }
          })
      } else if (
        frame.method === 'thread/goal/cleared' &&
        p['threadId'] === (state.thread ?? state.resume)
      ) {
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'goal.cleared' }),
          event: { type: 'goal.cleared' }
        })
      } else if (
        frame.method === 'item/completed' &&
        p['item']?.type === 'userMessage'
      ) {
        const clientId = p['item'].clientId
        // A queued item's message: Codex started it, in this turn.
        const queuedId =
          typeof clientId === 'string' && clientId.length > 0
            ? Object.entries(state.heldQueue).find(
                ([, held]) => held.clientId === clientId
              )?.[0]
            : undefined
        if (queuedId !== undefined && p['threadId'] === state.thread) {
          delete state.heldQueue[queuedId]
          state.queueRemovals = state.queueRemovals.filter(
            id => id !== queuedId
          )
          if (typeof p['turnId'] === 'string')
            state.turnCauses[p['turnId']] = { what: 'queued', workId: queuedId }
          workEvent(anchor, {
            type: 'work.ended',
            workId: queuedId,
            state: 'done',
            raw: p['item'] as JsonValue
          })
        }
        const parts = Array.isArray(p['item'].content) ? p['item'].content : []
        const images = parts.flatMap((part: any) =>
          part.type === 'localImage' &&
          typeof part.path === 'string' &&
          part.path.trim()
            ? [{ path: part.path }]
            : part.type === 'image' &&
                typeof part.url === 'string' &&
                part.url.trim()
              ? [{ url: part.url }]
              : []
        )
        if (typeof clientId === 'string' && state.steers[clientId]) {
          delete state.steers[clientId]
          out.push({
            type: 'steer-delivered',
            commandId: clientId,
            ...(typeof p['turnId'] === 'string' ? { turnId: p['turnId'] } : {}),
            ...(images.length ? { images } : {})
          })
        } else if (
          state.vendorTurn !== null &&
          p['turnId'] === state.vendorTurn &&
          p['threadId'] === state.thread &&
          typeof p['item'].id === 'string'
        ) {
          // A message Codex took from someone else, such as another client's
          // queued message, in a turn Codex started. Our own prompts start
          // our turns and our steers match by clientId, so neither lands here.
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'message.user',
              vendorId: p['item'].id
            }),
            event: {
              type: 'message.user',
              turnId: state.vendorTurn,
              text: parts
                .flatMap((part: any) =>
                  part.type === 'text' && typeof part.text === 'string'
                    ? [part.text]
                    : []
                )
                .join(''),
              steer: false,
              ...(images.length ? { images } : {}),
              sentBy: {
                kind: 'vendor' as const,
                ...(typeof clientId === 'string' && clientId.length > 0
                  ? { clientId }
                  : {})
              }
            }
          })
        }
      } else if (
        (frame.method === 'item/started' ||
          frame.method === 'item/completed') &&
        (p['item']?.type === 'commandExecution' ||
          p['item']?.type === 'fileChange' ||
          p['item']?.type === 'webSearch' ||
          p['item']?.type === 'mcpToolCall' ||
          p['item']?.type === 'dynamicToolCall' ||
          p['item']?.type === 'sleep' ||
          p['item']?.type === 'hookPrompt' ||
          p['item']?.type === 'functionCallOutput' ||
          p['item']?.type === 'enteredReviewMode' ||
          p['item']?.type === 'exitedReviewMode')
      ) {
        const item = threadItemSchema.safeParse(p['item'])
        const ownMcp =
          p['item']?.type === 'mcpToolCall' &&
          p['item']?.server === (state.declaredTools.name ?? 'hyper_host_tools')
        if (ownMcp) {
          if (frame.method === 'item/completed') {
            const id = String(p['item'].id)
            if (
              !state.socketItems.delete(id) &&
              p['item'].status === 'failed' &&
              item.success &&
              isToolItem(item.data)
            )
              projectTool(
                item.data,
                frame.method,
                String(p['turnId']),
                anchor,
                true,
                helperId
              )
          }
        } else if (item.success && isToolItem(item.data))
          projectTool(
            item.data,
            frame.method,
            String(p['turnId']),
            anchor,
            false,
            helperId,
            p['item'] as JsonValue
          )
      } else if (
        frame.method === 'item/commandExecution/outputDelta' &&
        typeof p['itemId'] === 'string' &&
        typeof p['delta'] === 'string'
      ) {
        const tracked = state.toolItems[p['itemId']]
        if (
          tracked !== undefined &&
          tracked.digest === undefined &&
          p['delta'].length > 0
        ) {
          tracked.output += p['delta']
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'tool.output',
              vendorId: p['itemId']
            }),
            event: {
              type: 'tool.output',
              turnId: p['turnId'],
              toolCallId: p['itemId'],
              itemId: p['itemId'],
              text: p['delta'],
              ...(helperId === undefined ? {} : { helperId })
            }
          })
        }
      } else if (
        frame.method === 'item/agentMessage/delta' ||
        frame.method === 'item/reasoning/summaryTextDelta' ||
        frame.method === 'item/reasoning/textDelta'
      ) {
        const item = String(p['itemId'])
        const delta = String(p['delta'] ?? '')
        const kind =
          frame.method === 'item/agentMessage/delta' ? 'text' : 'reasoning'
        const turnId = p['turnId']
        if (typeof turnId === 'string') {
          const previous = state.textItems.get(item)
          if (previous === undefined) {
            const metadata = state.agentItems[item]
            state.textItems.set(item, {
              ...(helperId === undefined ? {} : { helperId }),
              turnId,
              kind,
              text: delta,
              completed: false,
              ...(frame.method === 'item/reasoning/summaryTextDelta'
                ? { sawSummary: true, summaryText: delta }
                : {}),
              ...(frame.method === 'item/reasoning/textDelta'
                ? { sawContent: true, contentText: delta }
                : {}),
              ...(metadata === undefined ? {} : { metadata })
            })
          } else if (!previous.completed) {
            previous.text += delta
            if (frame.method === 'item/reasoning/summaryTextDelta') {
              previous.sawSummary = true
              previous.summaryText = (previous.summaryText ?? '') + delta
            }
            if (frame.method === 'item/reasoning/textDelta') {
              previous.sawContent = true
              previous.contentText = (previous.contentText ?? '') + delta
            }
          }
        }
        out.push({
          type: 'event',
          vendorItemId: item,
          key: sourceKey({ anchor, kind: 'delta', vendorId: item }),
          event: {
            type:
              frame.method === 'item/agentMessage/delta'
                ? 'text.delta'
                : 'reasoning.delta',
            itemId: item,
            text: delta,
            ...(frame.method === 'item/agentMessage/delta'
              ? {
                  label: state.agentItems[item]?.label ?? 'final_answer',
                  ...(state.agentItems[item]?.delivery === undefined
                    ? {}
                    : { delivery: state.agentItems[item].delivery })
                }
              : {}),
            turnId: p['turnId'],
            ...(helperId === undefined ? {} : { helperId })
          }
        })
      } else if (
        frame.method === 'item/completed' &&
        (p['item']?.type === 'agentMessage' || p['item']?.type === 'reasoning')
      ) {
        const item = String(p['item'].id)
        const trackedReasoning = state.textItems.get(item)
        const summary = Array.isArray(p['item'].summary)
          ? p['item'].summary.join('\n\n')
          : ''
        const content = Array.isArray(p['item'].content)
          ? p['item'].content.join('\n')
          : ''
        const useSummary =
          trackedReasoning?.sawSummary ||
          (!trackedReasoning?.sawContent && summary.length > 0)
        const text =
          p['item'].type === 'agentMessage'
            ? String(p['item'].text ?? '')
            : useSummary
              ? summary || trackedReasoning?.summaryText || ''
              : content || trackedReasoning?.contentText || ''
        const parsedItem =
          p['item'].type === 'agentMessage'
            ? threadItemSchema.safeParse(p['item'])
            : null
        const question =
          parsedItem?.success && parsedItem.data.type === 'agentMessage'
            ? readAsyncAgentQuestion(parsedItem.data)
            : null
        const metadata =
          parsedItem?.success && parsedItem.data.type === 'agentMessage'
            ? noteAgent(parsedItem.data)
            : undefined
        if (question === null || text.length > 0) {
          const completed: TextItem = {
            ...(helperId === undefined ? {} : { helperId }),
            turnId: p['turnId'],
            kind: p['item'].type === 'agentMessage' ? 'text' : 'reasoning',
            text,
            completed: true,
            ...(metadata === undefined ? {} : { metadata })
          }
          state.textItems.set(item, completed)
          finishText(item, completed, anchor)
        } else {
          state.textItems.delete(item)
        }
        if (
          question !== null &&
          p['threadId'] === state.thread &&
          p['turnId'] === state.turn &&
          !state.asyncSeen.includes(item) &&
          !Object.values(state.pending).some(
            pending =>
              pending.method === 'async-agent-question' ||
              pending.method === 'item/tool/requestUserInput'
          )
        ) {
          const request = requestId({
            incarnation: context.incarnation,
            connection: stdio,
            vendorRequestId: item,
            firstSeen: anchor
          })
          const visible: AskEvent = {
            type: 'question',
            questionId: `async:${item}`,
            questions: question.questions,
            request: p['item'] as JsonValue,
            turnId: String(p['turnId'])
          }
          state.asyncSeen.push(item)
          state.pending[request] = {
            id: item,
            turn: String(p['turnId']),
            thread: String(p['threadId']),
            method: 'async-agent-question',
            asyncQuestion: visible
          }
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'question', vendorId: item }),
            event: visible
          })
          out.push({
            type: 'request-opened',
            request,
            what: {
              kind: 'question',
              confirmsAnswers: true,
              origin: { turnId: null, helperId: null, caller: null },
              question: visible
            }
          })
        }
      } else if (frame.method !== undefined) {
        const notice = codexNotice(frame.method, p as JsonValue)
        if (notice?.kind === 'text')
          out.push({
            type: 'event',
            key: sourceKey({ anchor, kind: 'notice' }),
            event: {
              type: 'notice',
              ...(state.turn === null ? {} : { turnId: state.turn }),
              message: notice.text
            }
          })
      }
    }
    return { state, out }
  }
})
