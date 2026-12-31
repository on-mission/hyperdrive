import type { HeldWork, TurnFailure } from '../../events/schema.js'
import type { DeclaredToolSet, JsonValue } from '../../events/values.js'
import type {
  ConnectionId,
  MessageAnchor,
  RequestId
} from '../../keeper/record.js'
import type { ToolSocketState } from '../tool-socket.js'
import type { Offered } from './approval.js'
import { type Selection, type StartPlan, startPlanOf } from './settings.js'

/**
 * Antigravity over `agy acp`: one process per session, ACP JSON-RPC over
 * stdio, one JSON record per line. The fold reads agy's frames in order;
 * the driver turns commands into the frames agy expects.
 */

export const stdio = 'stdio#0' as ConnectionId

export type Frame = {
  id?: string | number
  method?: string
  result?: JsonValue
  error?: { code?: number; message?: string; data?: JsonValue }
  params?: JsonValue
}

/** The body saved at the end of a settled turn. */
export type Body = {
  tools?: {
    name?: string
    hash: string
    tools: {
      name: string
      description: string
      schemaVersion: number
      inputSchema: JsonValue
    }[]
  }
  vendorSessionId: string | null
  settings: Record<string, JsonValue>
  /** The consumer's tool socket, saved so a same-process replay continues it. */
  socket: ToolSocketState
  /** What agy reported at startup. Absent from a body saved before it was kept: unknown. */
  version?: string | null
  /** The plan agy confirmed, so a later change sends only what differs. */
  plan?: StartPlan | null
  /** The turn of each tool call still open when its turn ended, so its completion still lands there. */
  toolOwners?: Record<string, string>
  planArtifactPath?: string | null
  planArtifactCandidates?: Record<string, string>
  unanswered?: string[]
  /** Work agy holds past the turn that made it (a timer, a cron, a daemon command), by agy's call id. */
  held?: Record<string, HeldWork>
  /** agy's last `available_commands_update`, so a same-process replay still has it. */
  commands?: JsonValue
}

/** A run of one kind of streamed text in the open turn. */
export type Item = { kind: 'text' | 'reasoning'; id: string; text: string }

/**
 * A prompt we wrote that agy has not answered yet: the one that opened the
 * turn, or a message steered into it. `index` is its order in the turn.
 */
type OpenPrompt = { commandId: string; steer: boolean; index: number }

/**
 * One question of agy's ask_question form: its field, what it takes, and the
 * value agy wants for each option label.
 */
export type FormQuestion = {
  id: string
  /** Several values (an array field), one value, or typed text only. */
  takes: 'many' | 'one' | 'text'
  options: { label: string; value: string }[]
  /** The field for typed text (`<id>_other`), when there is one. */
  other: string | null
}

/** agy's form waiting for an answer: the elicitation it is, and its questions. */
export type OpenForm = {
  vendorId: string | number
  turn: string | null
  questions: FormQuestion[]
}

/** agy's request waiting for an answer, kept with the choices we offered. */
type PendingRequest = {
  vendorId: string | number
  offered: Offered[]
  turn: string | null
}

export type State = {
  /** The `update` of agy's last `available_commands_update` that carried a list. */
  commands: JsonValue | null
  /** This fold starts the session, so agy's announcement is still to come. */
  commandsComing: boolean
  unanswered: Record<string, true> | null
  hostChange: {
    id: string
    tools: DeclaredToolSet
    previous: DeclaredToolSet
    waiting: Record<string, string>
  } | null
  sessionId: string
  /** Set once agy has answered the request that opened its session. */
  vendorSessionId: string | null
  ready: boolean
  folder: string
  startup: 'new' | 'resume' | 'fork' | 'continue'
  /** The session a fork starts from, for the fork's own request. */
  forkSource: string | null
  settings: Record<string, JsonValue>
  /** The inbound decoder (agy's frames). */
  bytes: number[]
  anchor: MessageAnchor | null
  /** The outbound decoder (what we wrote), to see each prompt as it leaves. */
  outBytes: number[]
  outAnchor: MessageAnchor | null
  /** The open turn: its id is the command id of the prompt that started it, or a `vendor/` id. */
  turn: string | null
  /** agy started the open turn itself, with no prompt of ours open. */
  vendorTurn: boolean
  /** The armed close of agy's own turn: which usage update armed it. */
  vendorEnd: string | null
  /** Work agy holds past the turn that made it, by agy's call id, until agy reports its end. */
  held: Record<string, HeldWork>
  /** Calls that become held work if they are still running when their turn ends: agy's own frame. */
  heldCandidates: Record<string, { turn: string; update: JsonValue }>
  /** "Cancel everything" commands waiting for their session/cancel to be written. */
  cancelAll: string[]
  /** A session/cancel was written since the last prompt: agy's failures that follow are its cancels. */
  cancelWritten: boolean
  /** Prompts written in the open turn, by their JSON-RPC id, until agy answers them. */
  prompts: Record<string, OpenPrompt>
  /** How many prompts the open turn has had, the opening one included. */
  sent: number
  /** The first failed prompt of the turn; it decides how the turn ends. */
  failed: { failure: TurnFailure } | null
  /** agy said a prompt was cancelled. */
  cancelled: boolean
  /** A quota line agy sent in the open turn, still standing: the reset time it names. */
  quota: { message: string; resetsAt: number; raw: JsonValue } | null
  /** The answer to the latest prompt that gave one, if none failed. */
  latest: { index: number; stopReason: string | null } | null
  /** Each answer the open turn's prompts gave, steers and continuations included: its usage. */
  results: JsonValue[]
  /** The open turn's latest usage_update: occupancy and window size. */
  context: { used: number | null; limit: number | null }
  /** The turn that started each open tool call, by agy's call id. Its completion removes the entry. */
  toolOwners: Record<string, string>
  planArtifactPath: string | null
  planArtifactCandidates: Record<string, string>
  items: number
  open: Item | null
  /** The Stop for the open turn, as the manager recorded it. */
  interruptReason: 'stop' | null
  /** agy's requests waiting for an answer, by Hyper's request id. */
  pending: Record<string, PendingRequest>
  /** agy's ask_question forms waiting for an answer, by Hyper's request id. */
  forms: Record<string, OpenForm>
  /** agy's version from initialize. */
  version: string | null
  /** agy's ask_question call that is open in this turn, and the questions it asked. */
  ask: {
    toolCallId: string
    questions: AskQuestion[]
    /** agy's own ask_question arguments, unchanged. */
    request?: JsonValue
  } | null
  /** ask_question calls seen in this turn: their updates are questions, not tool events. */
  askIds: Record<string, true>
  /** agy's plain-text copy of the question is left out while it is pending. */
  suppressText: boolean
  /** The question the turn is held on, until the user answers it. */
  question: {
    key: RequestId
    questions: AskQuestion[]
    turn: string | null
  } | null
  /** The prompt that carries the answers to a question: it continues this turn. */
  continuing: string | null
  /** The plan the session runs with, once agy has confirmed it. */
  plan: StartPlan | null
  /** Setup sends still to confirm after the session opened. */
  setup: { id: string; method: string; params: JsonValue }[]
  /** The mode agy reported (current_mode_update) since our last set_mode was written. */
  reportedMode: string | null
  /** The consumer's declared tools, and the MCP entry that serves them. */
  tools: DeclaredToolSet
  servers: JsonValue[]
  /** The consumer's tool socket: its open calls and their replies. */
  socket: ToolSocketState
  /** Tool calls agy made for the consumer's tools, by agy's call id. */
  hostCalls: Record<string, true>
  /** A settings change being confirmed by agy, and the plan it will apply. */
  change: {
    commandId: string
    merged: Record<string, JsonValue>
    plan: StartPlan
    /** The plan before the change: what stays when only part of it is applied. */
    previous: StartPlan | null
    /** Whether agy has confirmed the model part of the change. */
    modelApplied: boolean
    steps: { id: string; method: string; params: JsonValue }[]
  } | null
}

export const bytes = (value: unknown) =>
  Buffer.from(`${JSON.stringify(value)}\n`)

/** The plan a set of Hyper settings starts with. Throws for one Antigravity cannot apply. */
export const planFrom = (settings: Record<string, unknown>): StartPlan => {
  const {
    model,
    settings: selection,
    appendSystemPrompt,
    publicMcpServers
  } = settings
  if (typeof model !== 'string' || model.length === 0)
    throw new Error('Antigravity requires a model.')
  const selected: Selection = {
    model,
    settings: (selection ?? {}) as Record<string, string | boolean>
  }
  return startPlanOf({
    selection: selected,
    appendSystemPrompt,
    publicMcpServers
  })
}

/** One question agy asked in its ask_question call. */
export type AskQuestion = { question: string; options: string[] }
