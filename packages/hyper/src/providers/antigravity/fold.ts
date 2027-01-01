import { jsonValueSchema } from '../../events/json.js'
import { PlanId } from '../../events/plan-id.js'
import type { AskEvent } from '../../events/question-answers.js'
import type {
  AskedQuestion,
  HeldWork,
  SessionEventInput
} from '../../events/schema.js'
import type { DeclaredToolSet, JsonValue } from '../../events/values.js'
import { decodeJsonLines, type JsonLine } from '../../keeper/json-lines.js'
import type {
  MessageAnchor,
  RecordEntry,
  RequestId
} from '../../keeper/record.js'
import { opId, requestId, sourceKey } from '../../keeper/record.js'
import type { FoldOutput, ProviderAgent } from '../contract.js'
import { confirmPrompt } from '../prompt-confirmation.js'
import { ToolSocket } from '../tool-socket.js'
import { approvalRequest, unknownRequest } from './approval.js'
import {
  AntigravityFailure,
  missingSession,
  quotaLine,
  resetAt
} from './failure.js'
import {
  antigravityEagerServer,
  antigravityEmptyHostAvailable,
  antigravityHostRelay
} from './host-relay.js'
import type { AntigravityOptions } from './index.js'
import { planArtifactCandidate, planArtifactText } from './plan-artifact.js'
import {
  metaOf,
  modeFromConfig,
  modelFromConfig,
  type StartPlan
} from './settings.js'
import type {
  AskQuestion,
  Body,
  FormQuestion,
  Frame,
  Item,
  State
} from './state.js'
import { bytes, planFrom, stdio } from './state.js'
import { AntigravityToolName } from './tool-name.js'
import { toolEvents } from './tools.js'
import { promptUsageEvents } from './usage.js'

/** The fields a settled turn's body keeps of what agy confirmed at startup and since. */
const learned = (state: {
  version: string | null
  plan: StartPlan | null
  held: Record<string, HeldWork>
  toolOwners: Record<string, string>
  planArtifactPath: string | null
  planArtifactCandidates: Record<string, string>
}) => ({
  version: state.version,
  plan: state.plan,
  toolOwners: structuredClone(state.toolOwners),
  ...(Object.keys(state.held).length === 0
    ? {}
    : { held: structuredClone(state.held) }),
  planArtifactPath: state.planArtifactPath,
  planArtifactCandidates: structuredClone(state.planArtifactCandidates)
})

/**
 * The mode agy has after a set_mode we sent, when it reports one other than
 * the one sent. Only `default` and `plan` are settings Hyper can state: a
 * report of any other mode is not applied.
 */
const reportedModeOf = (
  sent: string,
  reported: string | null
): 'default' | 'plan' | null =>
  (reported === 'default' || reported === 'plan') && reported !== sent
    ? reported
    : null

/** The settings with their interaction stated as the mode agy has. */
const interactionAs = (
  settings: Record<string, JsonValue>,
  mode: 'default' | 'plan'
): Record<string, JsonValue> => {
  const inner = settings['settings']
  const fields =
    inner !== null && typeof inner === 'object' && !Array.isArray(inner)
      ? inner
      : {}
  return { ...settings, settings: { ...fields, interaction: mode } }
}

/** A usage count agy reported: a nonnegative safe integer, or null when it did not. */
const countOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null

const send = (
  id: string,
  method: string,
  params?: unknown,
  actionId = id
): FoldOutput<Body> => ({
  type: 'send',
  actionId,
  connection: stdio,
  bytes: bytes({
    jsonrpc: '2.0',
    id,
    method,
    ...(params === undefined ? {} : { params })
  })
})

/** The inner settings record of a stored selection. */
const innerOf = (
  settings: Record<string, JsonValue>
): Record<string, JsonValue> => {
  const inner = settings['settings']
  return inner !== null && typeof inner === 'object' && !Array.isArray(inner)
    ? inner
    : {}
}

/**
 * The settings that state the mode agy reports, or null when they already
 * do, or when the mode is one no setting names. Under Full access agy's
 * own permission mode changes nothing Hyper states, so only Plan counts there.
 */
const settingsForMode = (
  inner: Record<string, JsonValue>,
  plan: StartPlan,
  reported: string
): Record<string, JsonValue> | null => {
  const next = { ...inner }
  if (reported === 'plan') next['interaction'] = 'plan'
  else if (reported === 'default' || reported === 'accept-edits') {
    if (inner['interaction'] === 'plan') next['interaction'] = 'default'
    if (!plan.skipPermissions)
      next['permission'] =
        reported === 'accept-edits' ? 'accept-edits' : 'supervised'
  } else return null
  return JSON.stringify(next) === JSON.stringify(inner) ? null : next
}

/** The plan, or null when the settings do not make one (a resumed body may hold none). */
const safePlan = (settings: unknown): StartPlan | null => {
  if (
    settings === null ||
    typeof settings !== 'object' ||
    Array.isArray(settings)
  )
    return null
  try {
    return planFrom(settings as Record<string, unknown>)
  } catch {
    return null
  }
}

/**
 * The request that opens agy's session: a new one, a fork, or a saved one by
 * `session/resume` or `session/load`. The consumer's servers and the appended
 * prompt are sent again every time.
 */
const sessionRequest = (
  plan: StartPlan,
  folder: string,
  opened:
    | {
        reopen: string
        by: 'session/resume' | 'session/load'
        actionId: string
      }
    | { fork: string }
    | null,
  servers: readonly JsonValue[]
): FoldOutput<Body> => {
  const meta = metaOf(plan)
  const shared = {
    cwd: folder,
    mcpServers: [...plan.mcpServers, ...servers] as JsonValue,
    ...(meta === undefined ? {} : { _meta: meta as JsonValue })
  }
  if (opened === null) return send('session/new', 'session/new', shared)
  if ('fork' in opened)
    return send('session/fork', 'session/fork', {
      sessionId: opened.fork,
      ...shared
    })
  return send(
    opened.by,
    opened.by,
    { sessionId: opened.reopen, ...shared },
    opened.actionId
  )
}

/**
 * The first reopen of a saved session is one action, whichever method it
 * uses. Builds before `session/resume` recorded it under this id, so a host
 * that takes over from one finds its load already sent and sends no other.
 */
const reopenAction = 'session/load'
/** The load that follows a refused resume: a second, separate send. */
const reopenFallbackAction = 'session/load/after-resume'

/**
 * How a saved session is reopened. `session/load` replays the whole
 * conversation, which the session's record already has; `session/resume`
 * replays nothing, where agy's `initialize` answer offers it.
 */
const reopenBy = (
  initialized: JsonValue | undefined
): 'session/resume' | 'session/load' => {
  const offered = (
    initialized as
      | { agentCapabilities?: { sessionCapabilities?: { resume?: unknown } } }
      | null
      | undefined
  )?.agentCapabilities?.sessionCapabilities?.resume
  return offered === undefined || offered === null || offered === false
    ? 'session/load'
    : 'session/resume'
}

/** The steps after a session opens: its model, then its mode when the permission level needs one. */
const setupSteps = (
  plan: StartPlan,
  sessionId: string
): { id: string; method: string; params: JsonValue }[] => [
  {
    id: 'session/set_model',
    method: 'session/set_model',
    params: { sessionId, modelId: plan.vendorModel }
  },
  ...(plan.mode === null
    ? []
    : [
        {
          id: 'session/set_mode',
          method: 'session/set_mode',
          params: { sessionId, modeId: plan.mode }
        }
      ])
]

type SchemaField = {
  type?: unknown
  title?: unknown
  enum?: unknown
  oneOf?: unknown
  anyOf?: unknown
  items?: SchemaField
}

/** A field's choices: `{ const, title }` entries, or plain `enum` values. */
const choicesOf = (
  field: SchemaField | undefined
): { label: string; value: string }[] => {
  const listed = Array.isArray(field?.anyOf)
    ? field.anyOf
    : Array.isArray(field?.oneOf)
      ? field.oneOf
      : null
  if (listed !== null)
    return listed.flatMap(item => {
      const choice = item as { const?: unknown; title?: unknown }
      if (typeof choice?.const !== 'string') return []
      return [
        {
          value: choice.const,
          label: typeof choice.title === 'string' ? choice.title : choice.const
        }
      ]
    })
  return Array.isArray(field?.enum)
    ? field.enum.flatMap(item =>
        typeof item === 'string' ? [{ value: item, label: item }] : []
      )
    : []
}

/**
 * agy's ask_question form: one field per question, `q1`, `q2`, …, with its
 * text as the title, and an optional typed-text field `qN_other`. An array
 * field takes several options. Null for any other form, which is then an
 * ordinary request.
 */
const formQuestions = (
  params: JsonValue | undefined
): { asked: AskedQuestion; form: FormQuestion }[] | null => {
  const request = params as
    | { mode?: unknown; requestedSchema?: { properties?: unknown } }
    | undefined
  const properties = request?.requestedSchema?.properties
  if (
    request?.mode !== 'form' ||
    properties === null ||
    typeof properties !== 'object' ||
    Array.isArray(properties)
  )
    return null
  const fields = properties as Record<string, SchemaField>
  const ids = Object.keys(fields)
    .filter(id => /^q\d+$/.test(id))
    .sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)))
  if (ids.length === 0) return null
  return ids.map(id => {
    const field = fields[id]
    const many = field?.type === 'array'
    const options = choicesOf(many ? field?.items : field)
    const other = fields[`${id}_other`] === undefined ? null : `${id}_other`
    const takes = many ? 'many' : options.length > 0 ? 'one' : 'text'
    return {
      form: { id, takes, options, other },
      asked: {
        id,
        text: typeof field?.title === 'string' ? field.title : '',
        options: options.map(option => ({ label: option.label })),
        multiSelect: many,
        allowsText: other !== null || takes === 'text'
      }
    }
  })
}

/**
 * What agy sends on its own, with no prompt open, that starts its own turn:
 * the model's text, reasoning, plan, a new tool call, or a request. A late
 * update of a call an earlier turn started stays that turn's.
 */
const opensVendorTurn = (
  frame: Frame,
  owners: Record<string, string>
): boolean => {
  if (typeof frame.method !== 'string') return false
  // A request agy sends: a permission request (session/request_permission),
  // a form (elicitation/create), or any other request it makes of the client.
  if (frame.method !== 'session/update') return frame.id !== undefined
  const update = (
    frame.params as
      | { update?: { sessionUpdate?: unknown; toolCallId?: unknown } }
      | undefined
  )?.update
  switch (update?.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
    case 'plan':
      return true
    case 'tool_call':
      return (
        typeof update.toolCallId !== 'string' ||
        owners[update.toolCallId] === undefined
      )
    default:
      return false
  }
}

/** The timer that closes agy's own turn, and how long after its usage update. */
const vendorEndTimer = 'antigravity-vendor-turn-end'
const vendorEndAfterMs = 2000

/**
 * What keeps agy's own turn open: anything agy sends but its usage, config,
 * commands and title updates, and a late update of an earlier turn's call;
 * and a prompt of ours.
 */
const isActivity = (
  frame: Frame,
  out: boolean,
  owners: Record<string, string>,
  turn: string | null
): boolean => {
  if (out) return frame.method === 'session/prompt'
  if (typeof frame.method !== 'string') return false
  if (frame.method !== 'session/update') return frame.id !== undefined
  const update = (
    frame.params as
      | { update?: { sessionUpdate?: unknown; toolCallId?: unknown } }
      | undefined
  )?.update
  const owner =
    typeof update?.toolCallId === 'string'
      ? owners[update.toolCallId]
      : undefined
  if (owner !== undefined && owner !== turn) return false
  const kind = update?.sessionUpdate
  return ![
    'usage_update',
    'available_commands_update',
    'config_option_update',
    'current_mode_update',
    'session_info_update'
  ].includes(String(kind))
}

/** A number agy may send as a string, read as a number. */
const numberOf = (value: unknown): number | undefined => {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number)
    ? number
    : undefined
}

/**
 * The held work an agy call becomes when it outlives its turn, from agy's
 * own frame: a `schedule` call (a timer by its delay, a cron by its
 * expression) or a daemon `run_command`. Null for any other call. agy's own
 * task id never reaches ACP, so the work id is agy's call id.
 */
const heldWorkOf = (
  update: JsonValue,
  workId: string,
  turn: string
): HeldWork | null => {
  const call = update as {
    name?: unknown
    title?: unknown
    rawInput?: unknown
    args?: unknown
  }
  const input = (call.rawInput ?? call.args ?? {}) as Record<string, unknown>
  const common = {
    workId,
    createdInTurn: turn,
    toolCallId: workId,
    raw: update
  }
  if (call.name === 'schedule') {
    const seconds = numberOf(input['DurationSeconds'])
    const expression = input['CronExpression']
    const prompt = input['Prompt']
    return {
      ...common,
      kind: 'schedule',
      state: 'pending',
      ...(typeof call.title === 'string' ? { title: call.title } : {}),
      ...(typeof prompt === 'string' ? { prompt } : {}),
      ...(typeof expression === 'string' && expression.length > 0
        ? { when: { kind: 'cron', expression } }
        : seconds !== undefined && seconds >= 0
          ? { when: { kind: 'once', afterMs: seconds * 1000 } }
          : {})
    }
  }
  if (call.name === 'run_command' && input['IsDaemon'] === true) {
    const command = input['CommandLine']
    const summary = input['toolSummary']
    const title = typeof summary === 'string' ? summary : call.title
    return {
      ...common,
      kind: 'task',
      what: 'command',
      state: 'running',
      ...(typeof command === 'string' ? { command } : {}),
      ...(typeof title === 'string' ? { title } : {})
    }
  }
  return null
}

/** The next setup send, or the session ready once none is left. */
const nextSetup = (state: State): FoldOutput<Body>[] => {
  const step = state.setup[0]
  if (step !== undefined) return [send(step.id, step.method, step.params)]
  state.ready = true
  if (state.vendorSessionId === null) return []
  return [
    {
      type: 'vendor-session',
      resume: { vendorSessionId: state.vendorSessionId }
    },
    // A resumed session is confirmed once its setup is done.
    ...(state.startup === 'resume'
      ? [{ type: 'resume-status' as const, status: 'confirmed' as const }]
      : [])
  ]
}

const isReply = (frame: Frame): boolean =>
  frame.method === undefined &&
  (frame.result !== undefined || frame.error !== undefined)

const commandIdOf = (promptId: string): string =>
  promptId.slice('command/'.length, -'/0'.length)

/** The questions in an ask_question call's arguments, or null when there are none to ask. */
const askQuestionsOf = (value: unknown): AskQuestion[] | null => {
  const questions = (value as { questions?: unknown } | null)?.questions
  if (!Array.isArray(questions) || questions.length === 0) return null
  const asked: AskQuestion[] = []
  for (const item of questions) {
    const question = (item as { question?: unknown } | null)?.question
    if (typeof question !== 'string' || question.length === 0) return null
    const options = (item as { options?: unknown }).options
    asked.push({
      question,
      options: Array.isArray(options)
        ? options.filter(
            (option): option is string => typeof option === 'string'
          )
        : []
    })
  }
  return asked
}

/** A note the manager wrote, read as JSON. Null when it is not one. */
const parseNote = (
  bytes: Uint8Array
): { type?: unknown; reason?: unknown } | null => {
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString())
    return value !== null && typeof value === 'object'
      ? (value as { type?: unknown; reason?: unknown })
      : null
  } catch {
    return null
  }
}

export const createFold = (
  options: Pick<AntigravityOptions, 'clientName'>
): ProviderAgent<State, Body>['fold'] => ({
  initial(input) {
    const state: State = {
      unanswered:
        input.mode === 'continue'
          ? input.body.unanswered === undefined
            ? null
            : Object.fromEntries(
                input.body.unanswered.map(id => [id, true as const])
              )
          : {},
      hostChange: null,
      sessionId: input.sessionId,
      vendorSessionId:
        input.mode === 'resume'
          ? input.resume.vendorSessionId
          : input.mode === 'continue'
            ? input.body.vendorSessionId
            : null,
      ready: input.mode === 'continue',
      folder: input.folder,
      startup: input.mode,
      forkSource: input.mode === 'fork' ? input.source.vendorSessionId : null,
      settings:
        input.mode === 'continue'
          ? input.body.settings
          : (input.settings as Record<string, JsonValue>),
      // A replaced host continues from what agy confirmed, not from the settings alone.
      plan:
        input.mode === 'continue'
          ? (input.body.plan ?? null)
          : safePlan(input.settings),
      setup: [],
      tools:
        // Every mode keeps the declared tools: a replaced host still meets the agent's calls.
        input.mode === 'continue'
          ? (input.body.tools ?? input.tools)
          : input.tools,
      servers:
        input.mode === 'continue'
          ? []
          : (ToolSocket.server(
              input,
              undefined,
              antigravityHostRelay(input.tools.name ?? 'hyper_host_tools'),
              {
                includeEmpty:
                  input.socketRoot !== undefined &&
                  input.tools.name !== undefined &&
                  antigravityEmptyHostAvailable(input)
              }
            ).map(antigravityEagerServer) as unknown as JsonValue[]),
      socket:
        input.mode === 'continue'
          ? input.body.socket
          : ToolSocket.initial({
              listChanged:
                input.socketRoot !== undefined &&
                (input.tools.tools.length > 0 ||
                  (input.tools.name !== undefined &&
                    antigravityEmptyHostAvailable(input)))
            }),
      hostCalls: {},
      change: null,
      bytes: [],
      anchor: null,
      outBytes: [],
      outAnchor: null,
      turn: null,
      vendorTurn: false,
      vendorEnd: null,
      held: input.mode === 'continue' ? (input.body.held ?? {}) : {},
      heldCandidates: {},
      cancelAll: [],
      cancelWritten: false,
      prompts: {},
      sent: 0,
      failed: null,
      cancelled: false,
      quota: null,
      latest: null,
      results: [],
      context: { used: null, limit: null },
      commands:
        input.mode === 'continue' ? (input.body.commands ?? null) : null,
      // agy announces after it opens a session. A fold that continues a
      // running agent reads no opening, so it has what the body kept.
      commandsComing: input.mode !== 'continue',
      toolOwners:
        input.mode === 'continue' ? (input.body.toolOwners ?? {}) : {},
      planArtifactPath:
        input.mode === 'continue'
          ? (input.body.planArtifactPath ?? null)
          : null,
      planArtifactCandidates:
        input.mode === 'continue'
          ? (input.body.planArtifactCandidates ?? {})
          : {},
      items: 0,
      open: null,
      interruptReason: null,
      pending: {},
      forms: {},
      version: input.mode === 'continue' ? (input.body.version ?? null) : null,
      ask: null,
      askIds: {},
      suppressText: false,
      question: null,
      continuing: null,
      reportedMode: null
    }
    if (input.mode === 'continue') return { state, out: [] }
    return {
      state,
      out: [
        send('initialize', 'initialize', {
          protocolVersion: 1,
          // agy then sends ask_question as a form: ids, multi-select and a text field.
          clientCapabilities: { elicitation: { form: {} } },
          clientInfo: { name: options.clientName, version: '1.0' }
        })
      ]
    }
  },
  apply(state, entry: RecordEntry, context) {
    const out: FoldOutput<Body>[] = []
    const toolChange = ToolSocket.settleChange(
      state.socket,
      state.hostChange,
      entry,
      'Antigravity'
    )
    state.hostChange = toolChange.change
    if (toolChange.tools !== undefined) state.tools = toolChange.tools
    out.push(...toolChange.out)
    const callsBefore = new Set(Object.keys(state.socket.calls))
    out.push(
      ...(ToolSocket.apply(
        state.socket,
        state.tools,
        { turnId: state.turn, helperId: null, caller: null },
        entry,
        context
      ) as FoldOutput<Body>[])
    )
    // Closes the open streamed item; its full text supersedes the deltas.
    const finish = (anchor: MessageAnchor) => {
      const item = state.open
      if (item === null) return
      state.open = null
      out.push({
        type: 'final',
        key: sourceKey({ anchor, kind: 'final', vendorId: item.id }),
        vendorItemId: item.id,
        event: {
          type: item.kind === 'text' ? 'text.completed' : 'reasoning.completed',
          itemId: item.id,
          text: item.text,
          turnId: state.turn ?? undefined
        }
      })
    }

    // agy's report that held work ended, or the process it lived in ending.
    const endWork = (
      anchor: MessageAnchor,
      workId: string,
      ended: 'done' | 'failed' | 'cancelled',
      raw: JsonValue
    ) => {
      if (state.held[workId] === undefined) return
      delete state.held[workId]
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'work.ended', vendorId: workId }),
        event: { type: 'work.ended', workId, state: ended, raw }
      })
    }

    if (entry.kind === 'exit') {
      finish(context.anchorAt(0))
      // agy's held work lives in its process: it ends with it. Nobody cancelled it.
      for (const workId of Object.keys(state.held))
        endWork(context.anchorAt(0), workId, 'failed', {
          exit: { code: entry.code, signal: entry.signal }
        })
      state.heldCandidates = {}
      return { state, out }
    }

    const stream = (
      kind: Item['kind'],
      text: string,
      anchor: MessageAnchor
    ) => {
      if (state.open !== null && state.open.kind !== kind) finish(anchor)
      if (state.open === null) {
        state.items += 1
        state.open = {
          kind,
          id: `${state.turn}:${kind}:${state.items}`,
          text: ''
        }
      }
      const item = state.open
      item.text += text
      out.push({
        type: 'event',
        vendorItemId: item.id,
        key: sourceKey({ anchor, kind: 'delta', vendorId: item.id }),
        event: {
          type: kind === 'text' ? 'text.delta' : 'reasoning.delta',
          itemId: item.id,
          text,
          turnId: state.turn ?? undefined
        }
      })
    }

    // The turn ends when its last open prompt is answered. The first
    // failed prompt decides it; otherwise the latest answer does.
    const endTurn = (
      anchor: MessageAnchor,
      replayFrom: JsonLine['replayFrom']
    ) => {
      const turn = state.turn ?? ''
      disarmVendorEnd()
      finish(anchor)
      const failed = state.failed
      const latest = state.latest
      const stop = latest?.stopReason ?? undefined
      const quota = state.quota
      // One usage event per turn, before its terminal event. A turn with no
      // usage reported (or no model to price it by) emits none.
      const model = state.plan?.vendorModel
      if (model !== undefined) {
        for (const event of promptUsageEvents({
          envelope: { sessionId: '', turnId: turn },
          model,
          results: state.results,
          context: state.context
        })) {
          const { sessionId: _sessionId, ...unscoped } =
            event as SessionEventInput & { sessionId?: string }
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: unscoped.type,
              vendorId: turn
            }),
            event: unscoped as SessionEventInput
          })
        }
      }
      const ending =
        failed !== null
          ? {
              type: 'turn.completed',
              turnId: turn,
              outcome: 'failed',
              error: failed.failure.message ?? 'Antigravity failed the turn.',
              failure: failed.failure
            }
          : quota !== null && (stop === undefined || stop === 'end_turn')
            ? {
                // agy's quota line still stood when its prompt ended: a refusal.
                type: 'turn.completed',
                turnId: turn,
                outcome: 'failed',
                error: quota.message,
                failure: AntigravityFailure.toFailure(quota.raw, {
                  kind: 'limit-reached',
                  resetsAt: quota.resetsAt,
                  message: quota.message,
                  sessionId: state.sessionId,
                  turnId: turn
                })
              }
            : state.cancelled
              ? state.interruptReason === 'stop'
                ? {
                    type: 'turn.completed',
                    turnId: turn,
                    outcome: 'stopped'
                  }
                : {
                    type: 'turn.completed',
                    turnId: turn,
                    outcome: 'interrupted'
                  }
              : stop === undefined || stop === 'end_turn'
                ? {
                    type: 'turn.completed',
                    turnId: turn,
                    outcome: 'completed'
                  }
                : {
                    type: 'turn.completed',
                    turnId: turn,
                    outcome: 'failed',
                    error: `Antigravity ended the turn without finishing it (stop reason: ${stop}).`,
                    failure: AntigravityFailure.toFailure(
                      state.results.at(-1),
                      {
                        kind: 'other',
                        message: `Antigravity ended the turn without finishing it (stop reason: ${stop}).`,
                        sessionId: state.sessionId,
                        turnId: turn
                      }
                    )
                  }
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'turn.completed', vendorId: turn }),
        event: ending
      })
      out.push(
        ...(ToolSocket.endTurn(state.socket, turn) as FoldOutput<Body>[])
      )
      for (const [id, form] of Object.entries(state.forms))
        if (form.turn === turn) {
          delete state.forms[id]
          out.push({
            type: 'request-closed',
            request: id as RequestId,
            how: 'turn-ended'
          })
        }
      // An approval still open when its turn ends is closed with it.
      for (const [id, request] of Object.entries(state.pending))
        if (request.turn === turn) {
          delete state.pending[id]
          out.push({
            type: 'request-closed',
            request: id as RequestId,
            how: 'turn-ended'
          })
        }
      // agy lets a turn end with daemon work still running (a cron, a daemon
      // command): that work is held past it. Stopped or cancelled, agy ends it.
      for (const [workId, candidate] of Object.entries(state.heldCandidates)) {
        if (candidate.turn !== turn) continue
        delete state.heldCandidates[workId]
        const work =
          state.cancelled || state.toolOwners[workId] !== turn
            ? null
            : heldWorkOf(candidate.update, workId, turn)
        if (work === null) continue
        state.held[workId] = work
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'work.changed', vendorId: workId }),
          event: { type: 'work.changed', work }
        })
      }
      state.turn = null
      state.vendorTurn = false
      state.prompts = {}
      state.sent = 0
      state.failed = null
      state.cancelled = false
      state.quota = null
      state.latest = null
      state.results = []
      state.context = { used: null, limit: null }
      state.interruptReason = null
      state.ask = null
      state.askIds = {}
      state.suppressText = false
      state.continuing = null
      if (state.change !== null || state.hostChange !== null) {
        // Not settled while agy has not answered the change: a replay from the
        // last settled end still sees the change and its answer. The next turn
        // that ends with nothing outstanding settles as usual.
        out.push({ type: 'turn-ended', turnId: turn, settled: false })
      } else
        out.push({
          type: 'turn-ended',
          turnId: turn,
          settled: true,
          body: {
            vendorSessionId: state.vendorSessionId,
            settings: state.settings,
            socket: structuredClone(state.socket),
            tools: {
              ...state.tools,
              tools: state.tools.tools.map(tool => ({ ...tool }))
            },
            ...learned(state),
            ...(state.unanswered === null
              ? {}
              : { unanswered: Object.keys(state.unanswered) }),
            ...(state.commands === null ? {} : { commands: state.commands })
          },
          replayFrom
        })
    }

    // The mode agy reports, once nothing of ours is changing it: stated when the
    // settings say another (a mode a session settled in, or one agy changed).
    const reportMode = (anchor: MessageAnchor) => {
      const plan = state.plan
      const reported = state.reportedMode
      if (
        !state.ready ||
        state.setup.length > 0 ||
        state.change !== null ||
        plan === null ||
        reported === null
      )
        return
      const next = settingsForMode(innerOf(state.settings), plan, reported)
      if (next === null) return
      const settings: Record<string, JsonValue> = {
        ...state.settings,
        settings: next
      }
      const confirmed = safePlan(settings)
      if (confirmed === null) return
      state.plan = { ...confirmed, vendorModel: plan.vendorModel }
      state.settings = settings
      out.push({
        type: 'settings-result',
        result: {
          kind: 'applied',
          reported: { model: settings['model'] ?? null, settings: next }
        }
      })
      if (typeof settings['model'] === 'string')
        out.push({
          type: 'event',
          key: sourceKey({
            anchor,
            kind: 'session.selection',
            vendorId: 'mode'
          }),
          event: {
            type: 'session.selection',
            model: settings['model'],
            settings: next,
            contextWindow: null,
            previousContext: null
          } as SessionEventInput
        })
    }

    // agy marks no end to work it starts itself. Its turn closes a while after a
    // usage update with nothing open, unless more activity arrives first; the
    // timer's note is recorded, so a replay closes it at the same place.
    const disarmVendorEnd = () => {
      if (state.vendorEnd === null) return
      state.vendorEnd = null
      out.push({ type: 'cancel-timer', timerId: vendorEndTimer })
    }
    const armVendorEnd = (anchor: MessageAnchor, turn: string) => {
      const armed = `${anchor.seq}:${anchor.byteOffset}`
      state.vendorEnd = armed
      out.push({
        type: 'arm-timer',
        timerId: vendorEndTimer,
        armedAt: anchor,
        afterMs: vendorEndAfterMs,
        note: bytes({ type: vendorEndTimer, turn, armed })
      })
    }

    // A consumer's tool call that opened is activity: it keeps agy's turn open.
    if (
      state.vendorEnd !== null &&
      Object.keys(state.socket.calls).some(key => !callsBefore.has(key))
    )
      disarmVendorEnd()

    // agy works with no prompt of ours open (a daemon task's wake, a cron tick):
    // the turn is agy's own. A prompt written into it is a steer.
    const openVendorTurn = (anchor: MessageAnchor) => {
      const turn = `vendor/${sourceKey({ anchor, kind: 'turn' })}`
      state.turn = turn
      state.vendorTurn = true
      state.sent = 1
      state.failed = null
      state.cancelled = false
      state.quota = null
      state.latest = null
      state.results = []
      state.context = { used: null, limit: null }
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'turn.started', vendorId: turn }),
        event: {
          type: 'turn.started',
          turnId: turn,
          // agy names no reason for a turn it starts.
          startedBy: { kind: 'vendor', cause: { what: 'other' } }
        }
      })
      out.push({ type: 'turn-started', turnId: turn })
    }

    // agy has answered the change: report what it confirmed, then settle.
    const settleChange = (
      replayFrom: JsonLine['replayFrom'],
      partial: boolean,
      refused?: JsonValue
    ): void => {
      const change = state.change
      if (change === null) return
      state.change = null
      let settings = change.merged
      let plan = change.plan
      // A mode we sent that agy then reports as another: the mode agy has is what applies.
      const sentMode =
        (change.plan.mode ?? 'default') !== (change.previous?.mode ?? 'default')
      const actual = sentMode
        ? reportedModeOf(
            String(change.plan.mode ?? 'default'),
            state.reportedMode
          )
        : null
      if (!partial && actual !== null) {
        plan = { ...plan, mode: actual }
        settings = interactionAs(settings, actual)
      }
      if (partial) {
        // The model moved and the mode did not: only the model is applied.
        const before = state.settings['settings']
        const previous = (
          before !== null &&
          typeof before === 'object' &&
          !Array.isArray(before)
            ? before
            : {}
        ) as Record<string, JsonValue>
        const kept = {
          ...((change.merged['settings'] ?? {}) as Record<string, JsonValue>)
        }
        for (const key of ['interaction', 'permission']) {
          if (key in previous) kept[key] = previous[key] as JsonValue
          else delete kept[key]
        }
        settings = { ...change.merged, settings: kept }
        plan = {
          ...change.plan,
          mode: change.previous?.mode ?? null,
          level: change.previous?.level ?? change.plan.level
        }
      }
      state.plan = plan
      state.settings = settings
      out.push({
        type: 'settings-result',
        ...(refused === undefined ? { commandId: change.commandId } : {}),
        result: {
          kind: 'applied',
          reported: {
            model: settings['model'] ?? null,
            settings: settings['settings'] ?? {}
          }
        }
      })
      if (refused !== undefined)
        publishSettingsRefusal(change.commandId, refused)
    }

    const publishSettingsRefusal = (
      commandId: string,
      error: JsonValue
    ): void => {
      out.push({
        type: 'settings-result',
        commandId,
        result: {
          kind: 'refused',
          error,
          failure: AntigravityFailure.refusal(
            'antigravity-settings-refused',
            error,
            {
              sessionId: state.sessionId,
              at: entry.stamp.wallMs
            }
          )
        }
      })
    }

    // agy refused the first step: nothing was applied.
    const refuseChange = (
      error: JsonValue,
      replayFrom: JsonLine['replayFrom']
    ): void => {
      const change = state.change
      if (change === null) return
      state.change = null
      publishSettingsRefusal(change.commandId, error)
    }

    // Shows the ask, every question at once, and holds the turn on it. Its
    // id is derived from the record's anchor. agy is answered by one prompt,
    // so each question takes a typed answer; ids are positions.
    const openQuestion = (
      anchor: MessageAnchor,
      questions: AskQuestion[],
      request: JsonValue
    ): void => {
      const key = requestId({
        incarnation: context.incarnation,
        connection: stdio,
        vendorRequestId: 'question',
        firstSeen: anchor
      })
      state.question = { key, questions, turn: state.turn }
      const asked = questions.map(
        (question, index): AskedQuestion => ({
          id: String(index + 1),
          text: question.question,
          options: question.options.map(label => ({ label })),
          multiSelect: false,
          allowsText: true
        })
      )
      const [first, ...rest] = asked
      if (first === undefined) return
      const event: AskEvent = {
        type: 'question',
        questionId: key,
        questions: [first, ...rest],
        request
      }
      // The request alone carries the question: the manager shows it once the
      // request is open for an answer, so an answer sent at once is taken.
      out.push({
        type: 'request-opened',
        request: key,
        what: {
          kind: 'question',
          origin: { turnId: state.turn, helperId: null, caller: null },
          question: event
        }
      })
    }

    if (entry.kind === 'note') {
      const toolNote = parseNote(entry.bytes) as {
        type?: unknown
        commandId?: unknown
        note?: { type?: unknown; tools?: unknown }
      } | null
      if (
        toolNote?.type === 'command-note' &&
        typeof toolNote.commandId === 'string' &&
        toolNote.note?.type === 'antigravity-host-tools'
      ) {
        const tools = toolNote.note.tools as DeclaredToolSet
        const change = ToolSocket.beginChange(
          state.socket,
          state.tools,
          tools,
          toolNote.commandId,
          context
        )
        state.tools = tools
        state.hostChange = change.change
        out.push(...change.out)
        return { state, out }
      }
      const steerNote = parseNote(entry.bytes) as {
        type?: unknown
        commandId?: unknown
        note?: { type?: unknown; outcome?: unknown }
      } | null
      const answerNote = parseNote(entry.bytes) as {
        type?: unknown
        commandId?: unknown
        note?: { type?: unknown; request?: unknown; text?: unknown }
      } | null
      // A declined ask: nothing goes to agy. The ask closes and the turn
      // that waited on it ends.
      if (
        answerNote?.type === 'command-note' &&
        typeof answerNote.commandId === 'string' &&
        answerNote.note?.type === 'antigravity-question-decline' &&
        state.question !== null &&
        answerNote.note.request === state.question.key
      ) {
        const open = state.question
        state.question = null
        state.suppressText = false
        out.push({
          type: 'event',
          key: sourceKey({
            anchor: context.anchorAt(0),
            kind: 'question.answered',
            vendorId: open.key
          }),
          event: {
            type: 'question.answered',
            questionId: open.key,
            answers: {},
            text: '',
            outcome: 'declined',
            ...(open.turn === null ? {} : { turnId: open.turn })
          }
        })
        out.push({ type: 'request-closed', request: open.key, how: 'answered' })
        if (state.turn !== null)
          endTurn(context.anchorAt(0), {
            seq: entry.stamp.seq + 1,
            byteOffset: 0
          })
        return { state, out }
      }
      if (
        answerNote?.type === 'command-note' &&
        typeof answerNote.commandId === 'string' &&
        answerNote.note?.type === 'antigravity-question-answer' &&
        state.question !== null &&
        answerNote.note.request === state.question.key
      ) {
        // The question is held open until its prompt goes out: a detach
        // between the two writes must still find it open.
        state.continuing = answerNote.commandId
        return { state, out }
      }
      if (
        steerNote?.type === 'command-note' &&
        typeof steerNote.commandId === 'string' &&
        steerNote.note?.type === 'antigravity-steer' &&
        steerNote.note.outcome === 'missed'
      ) {
        out.push({
          type: 'steer-result',
          commandId: steerNote.commandId,
          outcome: 'missed'
        })
        return { state, out }
      }
      const record = parseNote(entry.bytes) as {
        type?: unknown
        commandId?: unknown
        note?: { type?: unknown; settings?: unknown }
      } | null
      if (
        record?.type === 'command-note' &&
        typeof record.commandId === 'string' &&
        record.note?.type === 'antigravity-settings' &&
        record.note.settings !== null &&
        typeof record.note.settings === 'object' &&
        !Array.isArray(record.note.settings)
      ) {
        const merged = record.note.settings as Record<string, JsonValue>
        const replayFrom = { seq: entry.stamp.seq + 1, byteOffset: 0 }
        let plan: StartPlan
        try {
          plan = planFrom(merged)
        } catch (error) {
          out.push({
            type: 'settings-result',
            commandId: record.commandId,
            result: {
              kind: 'refused',
              error: {
                message:
                  error instanceof Error ? error.message : 'Invalid settings.'
              }
            }
          })
          return { state, out }
        }
        const steps: { id: string; method: string; params: JsonValue }[] = []
        const id = record.commandId
        if (
          state.vendorSessionId !== null &&
          (state.plan === null || plan.vendorModel !== state.plan.vendorModel)
        )
          steps.push({
            id: `settings/${id}/model`,
            method: 'session/set_model',
            params: {
              sessionId: state.vendorSessionId,
              modelId: plan.vendorModel
            }
          })
        // A null mode is agy's own default: the concrete mode is sent whenever the
        // confirmed mode is not the target, so a session can leave plan under Full.
        const targetMode = plan.mode ?? 'default'
        const confirmedMode = state.plan?.mode ?? 'default'
        if (
          state.vendorSessionId !== null &&
          (state.plan === null || targetMode !== confirmedMode)
        )
          steps.push({
            id: `settings/${id}/mode`,
            method: 'session/set_mode',
            params: { sessionId: state.vendorSessionId, modeId: targetMode }
          })
        state.change = {
          commandId: id,
          merged,
          plan,
          previous: state.plan,
          modelApplied: false,
          steps
        }
        if (steps[0] === undefined) settleChange(replayFrom, false)
        else out.push(send(steps[0].id, steps[0].method, steps[0].params))
        return { state, out }
      }
      const fired = parseNote(entry.bytes) as {
        type?: unknown
        turn?: unknown
        armed?: unknown
      } | null
      if (fired?.type === vendorEndTimer) {
        if (
          state.vendorTurn &&
          state.turn === fired.turn &&
          state.vendorEnd !== null &&
          state.vendorEnd === fired.armed
        ) {
          state.vendorEnd = null
          endTurn(context.anchorAt(0), {
            seq: entry.stamp.seq + 1,
            byteOffset: 0
          })
        }
        return { state, out }
      }
      const cancelAll = parseNote(entry.bytes) as {
        type?: unknown
        commandId?: unknown
        note?: { type?: unknown }
      } | null
      if (
        cancelAll?.type === 'command-note' &&
        typeof cancelAll.commandId === 'string' &&
        cancelAll.note?.type === 'antigravity-cancel-all'
      ) {
        // Answered once its session/cancel is written.
        state.cancelAll.push(cancelAll.commandId)
        return { state, out }
      }
      // The manager's record of a stop. It is never sent to agy.
      const note = parseNote(entry.bytes)
      if (
        note?.type === 'interrupt-intent' &&
        note.reason === 'stop' &&
        state.turn !== null &&
        state.question !== null
      ) {
        // A question the turn waits on is cancelled with it.
        const open = state.question
        state.question = null
        state.suppressText = false
        out.push({
          type: 'request-closed',
          request: open.key,
          how: 'cancelled'
        })
        state.interruptReason = 'stop'
        state.cancelled = true
        endTurn(context.anchorAt(0), {
          seq: entry.stamp.seq + 1,
          byteOffset: 0
        })
        return { state, out }
      }
      if (
        note?.type === 'interrupt-intent' &&
        note.reason === 'stop' &&
        state.turn !== null &&
        state.vendorTurn &&
        Object.keys(state.prompts).length === 0
      ) {
        // No prompt of ours is open, so agy sends no answer that could end the turn.
        state.interruptReason = 'stop'
        state.cancelled = true
        endTurn(context.anchorAt(0), {
          seq: entry.stamp.seq + 1,
          byteOffset: 0
        })
        return { state, out }
      }
      if (
        note?.type === 'interrupt-intent' &&
        note.reason === 'stop' &&
        state.turn !== null
      ) {
        state.interruptReason = 'stop'
      }
      return { state, out }
    }
    const isOut = entry.kind === 'bytes' && entry.dir === 'out'
    const decoder = isOut
      ? { bytes: state.outBytes, anchor: state.outAnchor }
      : state
    const messages: readonly JsonLine[] = decodeJsonLines(
      decoder,
      entry,
      context,
      isOut ? 'out' : 'in'
    )
    if (isOut) {
      state.outBytes = decoder.bytes
      state.outAnchor = decoder.anchor
    }

    for (const { anchor, value, replayFrom } of messages) {
      const frame = value as Frame
      // Every inbound message is passed on exactly as received, before what it maps to.
      if (!isOut)
        out.push({
          type: 'raw',
          key: sourceKey({ anchor, kind: 'raw' }),
          frame: value as JsonValue
        })

      if (
        state.vendorEnd !== null &&
        isActivity(frame, isOut, state.toolOwners, state.turn)
      )
        disarmVendorEnd()
      if (
        !isOut &&
        state.turn === null &&
        state.ready &&
        opensVendorTurn(frame, state.toolOwners)
      )
        openVendorTurn(anchor)

      if (isOut) {
        if (frame.method === 'session/set_mode') state.reportedMode = null
        if (frame.method === 'session/prompt') state.cancelWritten = false
        if (frame.method === 'session/cancel') {
          state.cancelWritten = true
          // agy answers no cancel: the write is the answer. ACP's cancel is a notification.
          for (const commandId of state.cancelAll)
            out.push({
              type: 'work-result',
              commandId,
              result: { op: 'cancel-all', raw: null }
            })
          // agy's own turn has no prompt whose answer could end it.
          if (
            state.cancelAll.length > 0 &&
            state.turn !== null &&
            state.vendorTurn &&
            Object.keys(state.prompts).length === 0
          ) {
            state.cancelled = true
            endTurn(anchor, replayFrom)
          }
          state.cancelAll = []
        }
        // Our answer to a form closes it; the answer command says what was given.
        if (frame.result !== undefined && frame.id !== undefined) {
          for (const [id, form] of Object.entries(state.forms))
            if (form.vendorId === frame.id) {
              delete state.forms[id]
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
                  ...(form.turn === null ? {} : { turnId: form.turn })
                }
              })
              out.push({
                type: 'request-closed',
                request: id as RequestId,
                how: 'answered'
              })
            }
        }
        // Our answer to an approval closes that request.
        if (frame.result !== undefined && frame.id !== undefined) {
          const answered = Object.entries(state.pending).find(
            ([, request]) => request.vendorId === frame.id
          )
          if (answered !== undefined) {
            delete state.pending[answered[0]]
            // The answer went out to agy: that is the disposition Hyper reports.
            out.push({
              type: 'reply-disposition',
              request: answered[0] as RequestId,
              status: 'accepted'
            })
            out.push({
              type: 'request-closed',
              request: answered[0] as RequestId,
              how: 'answered'
            })
          }
        }
        // A prompt we wrote: the first one opens its turn, later ones are steers.
        if (
          frame.method === 'session/prompt' &&
          typeof frame.id === 'string' &&
          frame.id.startsWith('command/') &&
          frame.id.endsWith('/0')
        ) {
          const commandId = commandIdOf(frame.id)
          if (state.unanswered !== null) state.unanswered[frame.id] = true
          if (state.turn === null) {
            state.turn = commandId
            state.sent = 0
            state.failed = null
            state.cancelled = false
            state.quota = null
            state.latest = null
            state.results = []
            state.context = { used: null, limit: null }
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'turn.started',
                vendorId: commandId
              }),
              event: { type: 'turn.started', turnId: commandId }
            })
            out.push({
              type: 'turn-started',
              turnId: commandId,
              commandId
            })
          }
          const continuation = state.continuing === commandId
          if (continuation) {
            state.continuing = null
            const open = state.question
            if (open !== null) {
              // The answers and their text come from the answer command.
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'question.answered',
                  vendorId: open.key
                }),
                event: {
                  type: 'question.answered',
                  questionId: open.key,
                  turnId: open.turn
                }
              })
              out.push({
                type: 'request-closed',
                request: open.key,
                how: 'answered'
              })
              state.question = null
              state.suppressText = false
            }
          }
          const steer = state.sent > 0 && !continuation
          state.prompts[frame.id] = {
            commandId,
            steer,
            index: state.sent
          }
          state.sent += 1
          // agy answers a steered prompt only when the turn ends, so the write is the
          // evidence that agy has the message: it is accepted, and shown, as it is written.
          if (steer) {
            out.push({
              type: 'steer-result',
              commandId,
              outcome: 'accepted'
            })
            out.push({ type: 'steer-delivered', commandId })
          }
        }
        continue
      }

      if (isReply(frame) && frame.id === 'initialize') {
        if (frame.error !== undefined) {
          out.push(
            AntigravityFailure.startup(frame.error, {
              sessionId: state.sessionId,
              at: entry.stamp.wallMs
            })
          )
          continue
        }
        const version = (
          frame.result as { agentInfo?: { version?: unknown } } | undefined
        )?.agentInfo?.version
        state.version = typeof version === 'string' ? version : null
        if (state.plan === null) {
          out.push({
            type: 'problem',
            failure: {
              code: 'antigravity-settings',
              message: 'Antigravity has no valid start settings.',
              detail: {}
            },
            options: ['restart-agent']
          })
          continue
        }
        out.push(
          sessionRequest(
            state.plan,
            state.folder,
            state.startup === 'resume' && state.vendorSessionId !== null
              ? {
                  reopen: state.vendorSessionId,
                  by: reopenBy(frame.result),
                  actionId: reopenAction
                }
              : state.startup === 'fork' && state.forkSource !== null
                ? { fork: state.forkSource }
                : null,
            state.servers
          )
        )
        continue
      }
      if (
        isReply(frame) &&
        (frame.id === 'session/new' ||
          frame.id === 'session/resume' ||
          frame.id === 'session/load' ||
          frame.id === 'session/fork')
      ) {
        if (frame.error !== undefined) {
          // Only load's error says whether the conversation is gone, so any
          // refused resume is asked again as a load, once.
          if (
            frame.id === 'session/resume' &&
            state.plan !== null &&
            state.vendorSessionId !== null
          ) {
            out.push(
              sessionRequest(
                state.plan,
                state.folder,
                {
                  reopen: state.vendorSessionId,
                  by: 'session/load',
                  actionId: reopenFallbackAction
                },
                state.servers
              )
            )
            continue
          }
          if (frame.id === 'session/load' && missingSession(frame.error)) {
            out.push({
              type: 'resume-status',
              status: 'missing',
              failure: AntigravityFailure.refusal(
                'resume-target-missing',
                frame.error,
                {
                  kind: 'conversation-missing',
                  sessionId: state.sessionId,
                  ...(frame.error.message
                    ? {}
                    : {
                        message:
                          'Antigravity could not find the saved conversation.'
                      })
                }
              )
            })
          } else
            out.push(
              AntigravityFailure.startup(frame.error, {
                sessionId: state.sessionId,
                at: entry.stamp.wallMs
              })
            )
          continue
        }
        const sessionId =
          state.startup === 'resume' && state.vendorSessionId !== null
            ? state.vendorSessionId
            : (frame.result as { sessionId?: string } | undefined)?.sessionId
        if (
          typeof sessionId !== 'string' ||
          (state.startup === 'fork' && sessionId === state.forkSource)
        ) {
          out.push({
            type: 'problem',
            failure: {
              code: 'antigravity-startup-failed',
              message:
                typeof sessionId === 'string'
                  ? 'Antigravity forked the session onto itself.'
                  : 'Antigravity did not return a session id.',
              detail: { reply: frame.id }
            },
            options: ['restart-agent']
          })
          continue
        }
        state.vendorSessionId = sessionId
        // The mode the session opened in, until a set_mode of ours replaces it.
        const opened = (
          frame.result as { modes?: { currentModeId?: unknown } } | undefined
        )?.modes?.currentModeId
        if (typeof opened === 'string') state.reportedMode = opened
        // The model, then the mode, are confirmed before the session is ready.
        state.setup =
          state.plan === null ? [] : setupSteps(state.plan, sessionId)
        out.push(...nextSetup(state))
        reportMode(anchor)
        continue
      }

      // A setup send's answer: the next one, or the session is ready.
      if (
        isReply(frame) &&
        typeof frame.id === 'string' &&
        state.setup[0]?.id === frame.id
      ) {
        if (frame.error !== undefined) {
          state.setup = []
          out.push(
            AntigravityFailure.startup(frame.error, {
              sessionId: state.sessionId,
              at: entry.stamp.wallMs
            })
          )
          continue
        }
        const answered = state.setup[0]
        state.setup = state.setup.slice(1)
        // The mode the session opened in is the one agy reports, when it reports another.
        if (answered?.method === 'session/set_mode' && state.plan !== null) {
          const actual = reportedModeOf(
            String(state.plan.mode ?? 'default'),
            state.reportedMode
          )
          if (actual !== null) {
            state.plan = { ...state.plan, mode: actual }
            state.settings = interactionAs(state.settings, actual)
          }
        }
        out.push(...nextSetup(state))
        reportMode(anchor)
        continue
      }

      // A settings change's answer: the next send, or the change is settled.
      if (
        isReply(frame) &&
        typeof frame.id === 'string' &&
        state.change !== null &&
        state.change.steps[0]?.id === frame.id
      ) {
        const change = state.change
        if (frame.error !== undefined) {
          if (change.modelApplied)
            settleChange(replayFrom, true, frame.error as JsonValue)
          else refuseChange(frame.error as JsonValue, replayFrom)
          continue
        }
        if (frame.id.endsWith('/model')) change.modelApplied = true
        change.steps = change.steps.slice(1)
        const next = change.steps[0]
        if (next !== undefined) {
          out.push(send(next.id, next.method, next.params))
          continue
        }
        settleChange(replayFrom, false)
        continue
      }

      if (
        isReply(frame) &&
        typeof frame.id === 'string' &&
        state.unanswered !== null
      )
        delete state.unanswered[frame.id]

      // agy's answer to one of our prompts.
      if (
        isReply(frame) &&
        typeof frame.id === 'string' &&
        state.prompts[frame.id] !== undefined
      ) {
        const prompt = state.prompts[frame.id]!
        delete state.prompts[frame.id]
        // An answer ends its reply: the text streamed so far is complete. A refused
        // steer is no reply of its own, so the answer it was sent into keeps going.
        if (!(prompt.steer && frame.error !== undefined)) finish(anchor)
        let holdAsk = false
        if (frame.error === undefined)
          state.results.push((frame.result ?? null) as JsonValue)
        if (frame.error !== undefined) {
          // A steer agy has already taken is never sent again: its error, in agy's
          // words, ends the turn failed.
          state.failed ??= {
            failure: AntigravityFailure.toFailure(frame.error, {
              at: entry.stamp.wallMs,
              sessionId: state.sessionId,
              turnId: state.turn ?? prompt.commandId
            })
          }
        } else {
          const stop = (frame.result as { stopReason?: string } | undefined)
            ?.stopReason
          if (!prompt.steer && state.turn !== null && stop !== undefined) {
            const evidence = jsonValueSchema.safeParse(value)
            if (evidence.success)
              confirmPrompt(
                out,
                anchor,
                prompt.commandId,
                state.turn,
                evidence.data
              )
          }
          holdAsk =
            (stop === undefined || stop === 'end_turn') &&
            state.failed === null &&
            !state.cancelled
          if (stop === 'cancelled' || stop === 'canceled')
            state.cancelled = true
          if (state.latest === null || prompt.index > state.latest.index)
            state.latest = {
              index: prompt.index,
              stopReason: stop ?? null
            }
        }
        if (Object.keys(state.prompts).length === 0) {
          if (holdAsk && state.ask !== null) {
            // agy ended its answer with a question open: the turn waits for it.
            const ask = state.ask
            state.ask = null
            state.suppressText = false
            openQuestion(anchor, ask.questions, ask.request ?? null)
          } else endTurn(anchor, replayFrom)
        }
        continue
      }

      // Config updates report agy's applied model and effort even when the
      // set_model reply is empty.
      if (frame.method === 'session/update') {
        const activity = (
          frame.params as { update?: { sessionUpdate?: unknown } } | undefined
        )?.update
        if (
          state.turn !== null &&
          state.unanswered !== null &&
          Object.keys(state.unanswered).length === 1 &&
          Object.values(state.prompts).length === 1 &&
          Object.values(state.prompts)[0]?.commandId === state.turn &&
          Object.values(state.prompts)[0]?.steer === false &&
          [
            'agent_message_chunk',
            'agent_thought_chunk',
            'plan',
            'tool_call'
          ].includes(String(activity?.sessionUpdate))
        )
          confirmPrompt(out, anchor, state.turn, state.turn, value as JsonValue)
        if (state.turn !== null && activity?.sessionUpdate === 'tool_call')
          state.quota = null
        // agy's commands and skills. ACP sends the full list each time.
        const announcedFor = (frame.params as { sessionId?: unknown })
          ?.sessionId
        if (
          activity?.sessionUpdate === 'available_commands_update' &&
          (state.vendorSessionId === null ||
            typeof announcedFor !== 'string' ||
            announcedFor === state.vendorSessionId) &&
          Array.isArray(
            (activity as { availableCommands?: unknown }).availableCommands
          )
        )
          state.commands = activity as JsonValue
        const current = (
          frame.params as
            | {
                update?: {
                  sessionUpdate?: unknown
                  currentModeId?: unknown
                  configOptions?: unknown
                }
              }
            | undefined
        )?.update
        if (
          current?.sessionUpdate === 'current_mode_update' &&
          typeof current.currentModeId === 'string'
        )
          state.reportedMode = current.currentModeId
        const configuredMode =
          current?.sessionUpdate === 'config_option_update'
            ? modeFromConfig(current.configOptions)
            : undefined
        if (configuredMode !== undefined) state.reportedMode = configuredMode
        const change = state.change
        if (
          current?.sessionUpdate === 'config_option_update' &&
          state.vendorSessionId !== null &&
          (state.ready || state.setup.length > 0) &&
          !state.setup.some(step => step.method === 'session/set_model') &&
          (change === null || change.modelApplied)
        ) {
          const actual = modelFromConfig(current.configOptions)
          const plan = change?.plan ?? state.plan
          const configured = change?.merged ?? state.settings
          if (
            actual !== undefined &&
            plan !== null &&
            actual.vendorModel !== plan.vendorModel
          ) {
            const settings = {
              ...((configured['settings'] ?? {}) as Record<string, JsonValue>)
            }
            if (actual.effort !== undefined) settings['effort'] = actual.effort
            else delete settings['effort']
            const reported = { model: actual.model, settings }
            const confirmed = { ...plan, vendorModel: actual.vendorModel }
            if (change !== null) {
              change.plan = confirmed
              change.merged = { ...configured, ...reported }
            } else {
              state.plan = confirmed
              state.settings = { ...configured, ...reported }
              out.push({
                type: 'settings-result',
                result: { kind: 'applied', reported }
              })
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'session.selection' }),
                event: {
                  type: 'session.selection',
                  ...reported,
                  contextWindow: null,
                  previousContext: null
                }
              })
            }
          }
        }
        if (
          configuredMode !== undefined ||
          current?.sessionUpdate === 'current_mode_update'
        )
          reportMode(anchor)
      }
      // Streamed answer, reasoning and tool activity for the open turn.
      if (frame.method === 'session/update') {
        const update = (frame.params as { update?: JsonValue } | undefined)
          ?.update
        // agy's ask_question call: its questions are held as a question, not shown as a tool.
        const ask = update as
          | {
              sessionUpdate?: unknown
              toolCallId?: unknown
              name?: unknown
              status?: unknown
              args?: unknown
              rawInput?: unknown
            }
          | undefined
        if (
          state.turn !== null &&
          (ask?.sessionUpdate === 'tool_call' ||
            ask?.sessionUpdate === 'tool_call_update') &&
          typeof ask.toolCallId === 'string' &&
          (ask.name === 'ask_question' || state.askIds[ask.toolCallId] === true)
        ) {
          const id = ask.toolCallId
          state.askIds[id] = true
          if (
            ask.status === 'completed' ||
            ask.status === 'failed' ||
            ask.status === 'cancelled'
          ) {
            if (state.ask?.toolCallId === id) state.ask = null
            state.suppressText = false
          } else {
            const args = ask.args ?? ask.rawInput
            const questions = askQuestionsOf(args)
            if (questions !== null)
              state.ask = {
                toolCallId: id,
                questions,
                ...(args === undefined ? {} : { request: args as JsonValue })
              }
            if (ask.status === 'pending') state.suppressText = true
          }
          continue
        }
        // A call that can outlive its turn, and the end of one that did.
        const work = update as
          | {
              sessionUpdate?: unknown
              toolCallId?: unknown
              status?: unknown
              rawOutput?: unknown
            }
          | undefined
        const workId =
          typeof work?.toolCallId === 'string' ? work.toolCallId : undefined
        if (
          workId !== undefined &&
          work?.sessionUpdate === 'tool_call' &&
          state.turn !== null &&
          update !== undefined &&
          heldWorkOf(update, workId, state.turn) !== null
        )
          state.heldCandidates[workId] = { turn: state.turn, update }
        if (
          workId !== undefined &&
          (work?.status === 'completed' ||
            work?.status === 'failed' ||
            work?.status === 'cancelled')
        ) {
          delete state.heldCandidates[workId]
          const held = state.held[workId]
          if (held !== undefined && update !== undefined) {
            const exit = (work.rawOutput as { exit_code?: unknown } | undefined)
              ?.exit_code
            endWork(
              anchor,
              workId,
              work.status === 'completed'
                ? typeof exit === 'number' && exit !== 0
                  ? 'failed'
                  : 'done'
                : work.status === 'cancelled' || state.cancelWritten
                  ? 'cancelled'
                  : 'failed',
              update
            )
          }
        }
        // agy's usage update reports the open turn's occupancy.
        if (
          state.turn !== null &&
          (update as { sessionUpdate?: unknown } | undefined)?.sessionUpdate ===
            'usage_update'
        ) {
          const usage = update as { used?: unknown; size?: unknown }
          state.context = {
            used: countOf(usage.used),
            limit: countOf(usage.size)
          }
          // Outside a steered turn, text after agy's usage update is a new reply.
          if (state.sent <= 1) finish(anchor)
          // agy's own turn ends with the model call that leaves nothing open.
          const turn = state.turn
          if (
            state.vendorTurn &&
            Object.keys(state.prompts).length === 0 &&
            state.question === null &&
            state.ask === null &&
            !Object.values(state.toolOwners).includes(turn) &&
            !Object.values(state.pending).some(
              request => request.turn === turn
            ) &&
            // A consumer's tool call still running in this turn.
            !Object.values(state.socket.calls).some(
              call => (call.origin.owningTurnId ?? call.origin.turnId) === turn
            ) &&
            // A form of agy's waiting for the consumer's answer.
            !Object.values(state.forms).some(form => form.turn === turn)
          ) {
            if (turn !== null) armVendorEnd(anchor, turn)
            continue
          }
        }
        // A call for one of the consumer's tools is shown by the socket. agy's
        // own copy stays raw, so there is no second tool event.
        const call = update as
          | { toolCallId?: unknown; name?: unknown }
          | undefined
        const callId =
          typeof call?.toolCallId === 'string' ? call.toolCallId : undefined
        if (
          callId !== undefined &&
          typeof call?.name === 'string' &&
          ToolSocket.ownsTool(state.tools, call.name, AntigravityToolName.mcp)
        )
          state.hostCalls[callId] = true
        // A call belongs to the turn that started it. An update for a call of an
        // ended turn, or for a call no turn started, stays raw: never the running turn's.
        const started =
          (update as { sessionUpdate?: unknown } | undefined)?.sessionUpdate ===
          'tool_call'
        const owner =
          callId === undefined
            ? undefined
            : (state.toolOwners[callId] ??
              (started && state.turn !== null ? state.turn : undefined))
        if (
          started &&
          callId !== undefined &&
          owner !== undefined &&
          update !== undefined
        ) {
          const candidate = planArtifactCandidate(
            update,
            state.vendorSessionId,
            typeof state.plan?.mode === 'string' ? state.plan.mode : null
          )
          if (candidate !== undefined)
            state.planArtifactCandidates[callId] = candidate
        }
        const reported =
          update === undefined ||
          callId === undefined ||
          (callId !== undefined && state.hostCalls[callId] === true) ||
          owner === undefined
            ? null
            : toolEvents(update, owner)
        // A call still running when a Stop ended the turn is stopped, even when agy
        // reports its cancellation as a failure, as the stop was asked for.
        const events =
          reported === null || state.interruptReason !== 'stop'
            ? reported
            : reported.map(event =>
                event.type === 'tool.completed' && event['status'] === 'failed'
                  ? { ...event, status: 'stopped' }
                  : event
              )
        if (events !== null && callId !== undefined) {
          // A completion ends the call: its owner is no longer needed, so a repeat adds nothing.
          if (events.some(event => event.type === 'tool.completed'))
            delete state.toolOwners[callId]
          else if (events.length > 0) state.toolOwners[callId] = owner!
        }
        if (events !== null && events.length > 0 && callId !== undefined) {
          // A late update of an ended turn leaves the running turn's text alone.
          if (owner === state.turn) finish(anchor)
          for (const event of events)
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: event.type,
                vendorId: String(event['toolCallId'])
              }),
              event
            })
          const terminal = events.some(event => event.type === 'tool.completed')
          const completed = events.some(
            event =>
              event.type === 'tool.completed' && event['status'] === 'completed'
          )
          const candidate = state.planArtifactCandidates[callId]
          if (terminal) delete state.planArtifactCandidates[callId]
          if (completed && candidate !== undefined)
            state.planArtifactPath = candidate
          const path = candidate ?? state.planArtifactPath
          const text =
            completed && path !== null && update !== undefined
              ? planArtifactText(update, path)
              : undefined
          if (text !== undefined && owner !== undefined) {
            const planId = PlanId.prose(state.sessionId, null)
            out.push({
              type: 'event',
              key: sourceKey({
                anchor,
                kind: 'plan.snapshot',
                vendorId: planId
              }),
              event: {
                type: 'plan',
                state: 'snapshot',
                role: 'prose',
                planId,
                turnId: owner,
                text
              }
            })
          }
          continue
        }
        const chunk = update as
          | { sessionUpdate?: string; content?: { text?: unknown } }
          | undefined
        const text = chunk?.content?.text
        if (
          state.turn !== null &&
          (chunk?.sessionUpdate === 'agent_message_chunk' ||
            chunk?.sessionUpdate === 'agent_thought_chunk') &&
          typeof text === 'string' &&
          text.length > 0 &&
          !(chunk.sessionUpdate === 'agent_message_chunk' && state.suppressText)
        ) {
          const reset = resetAt(text, entry.stamp.wallMs, quotaLine)
          if (reset === null && text.trim().length > 0) state.quota = null
          if (reset !== null)
            state.quota = {
              message: text,
              resetsAt: reset,
              raw: frame as JsonValue
            }
          stream(
            chunk.sessionUpdate === 'agent_message_chunk'
              ? 'text'
              : 'reasoning',
            text,
            anchor
          )
          continue
        }
      }

      // agy's ask_question as a form: a question, answered with the form's values.
      // Only a form of a call agy named ask_question is one: a form from an
      // MCP server is that server's own request, whatever its fields are named.
      const askCall = (
        frame.params as { toolCallId?: unknown } | null | undefined
      )?.toolCallId
      if (
        frame.method === 'elicitation/create' &&
        frame.id !== undefined &&
        typeof askCall === 'string' &&
        state.askIds[askCall] === true
      ) {
        const questions = formQuestions(frame.params)
        if (questions !== null) {
          const key = requestId({
            incarnation: context.incarnation,
            connection: stdio,
            vendorRequestId: frame.id,
            firstSeen: anchor
          })
          state.forms[key] = {
            vendorId: frame.id,
            turn: state.turn,
            questions: questions.map(item => item.form)
          }
          const [first, ...rest] = questions.map(item => item.asked)
          if (first !== undefined) {
            out.push({
              type: 'request-opened',
              request: key,
              what: {
                kind: 'question',
                origin: { turnId: state.turn, helperId: null, caller: null },
                question: {
                  type: 'question',
                  questionId: key,
                  questions: [first, ...rest],
                  request: value as JsonValue
                }
              }
            })
            continue
          }
        }
      }

      // agy asks the user for permission: every option it offers is a choice.
      // Any other request is opened too, with no choices: the consumer answers it.
      if (
        typeof frame.method === 'string' &&
        frame.id !== undefined &&
        frame.method !== 'session/update'
      ) {
        const key = requestId({
          incarnation: context.incarnation,
          connection: stdio,
          vendorRequestId: frame.id,
          firstSeen: anchor
        })
        const asked =
          frame.method === 'session/request_permission'
            ? approvalRequest(frame.params, {
                server: state.tools.name ?? 'hyper_host_tools',
                selected: state.tools.tools.map(tool => tool.name)
              })
            : unknownRequest(frame.method)
        state.pending[key] = {
          vendorId: frame.id,
          offered: asked.offered,
          turn: state.turn
        }
        out.push({
          type: 'request-opened',
          request: key,
          what: {
            kind: 'approval',
            origin: {
              turnId: state.turn,
              helperId: null,
              caller: null
            },
            subject: {
              type: 'approval.requested',
              request: value as JsonValue,
              subject: asked.subject,
              choices: asked.offered.map(offer => offer.choice),
              ...(asked.toolCallId === null
                ? {}
                : { toolCallId: asked.toolCallId })
            } as unknown as JsonValue
          }
        })
      }
    }
    return { state, out }
  }
})
