import type {
  DeclaredToolSet,
  Failure,
  JsonValue,
  SessionSettings
} from '../../events/values.js'
import type { DecoderState } from '../../keeper/json-lines.js'
import type { ConnectionId, Incarnation } from '../../keeper/record.js'
import type { ToolSocketState } from '../tool-socket.js'
import type { freshToolMemory, SavedToolMemory } from './tools.js'
import type { GrokTurnUsage } from './usage.js'
import type { GrokWork, GrokWorkMemo } from './work.js'

/**
 * Replay calls `initial` then `apply` for every record entry. `encode`
 * is not called again and must not write state. The command id rides on
 * the JSON-RPC id (`command/<id>/0`); event keys use the message anchor.
 */
export const stdio = 'stdio#0' as ConnectionId

type Startup = 'new' | 'resume' | 'continue' | 'fork'

type OpenItem = { kind: 'text' | 'reasoning'; id: string; text: string }

/**
 * One Grok sub-agent. `id` is the child session id and the public helperId.
 * Its text and tools stay on the turn that spawned it, after that turn ends.
 */
export type Helper = {
  id: string
  turnId: string | null
  name: string | null
  items: number
  open: OpenItem | null
  settled: boolean
  failed: boolean
  failureText: string | null
  /** A Stop ended the turn this helper was started on. */
  userStop: boolean
  /** Started by another helper. Its usage stays inside that helper's total. */
  nested: boolean
  /** Wake-up message text an older host saved, not yet emitted. */
  reaction: string | null
  /**
   * The helper's usage after its parent's turn ended. It goes on Grok's
   * wake-up turn for this helper, or on a turn of its own when Grok does
   * not wake for it. Never on the parent's turn.
   */
  lateUsage: GrokTurnUsage | null
  /** Grok said it will wake for this helper (`will_wake`). */
  wakes: boolean
}

/** Where a held frame was first seen, so a later spawn keeps its event key. */
export type HeldAnchor = {
  incarnation: string
  connection: string
  dir: 'in' | 'out' | 'note'
  seq: number
  byteOffset: number
}

/** A child update or a finish that arrived before `subagent_spawned`. */
export type HeldItem =
  | { kind: 'frame'; anchor: HeldAnchor; value: JsonValue }
  | { kind: 'finish'; anchor: HeldAnchor; update: JsonValue }

export type SavedHelper = {
  id: string
  turnId: string | null
  name?: string
  items: number
  open?: OpenItem
  settled: boolean
  failed: boolean
  failureText?: string
  userStop?: true
  nested?: true
  reaction?: string
  lateUsage?: SavedUsage
  wakes?: true
}

/** A `GrokTurnUsage` as saved JSON. */
export type SavedUsage = {
  tokens: {
    input: number | null
    cachedRead: number | null
    cacheCreation: number | null
    output: number | null
    reasoning: number | null
    total: number | null
  }
  costUsd: number | null
  clauses: string[]
  costUnreadable: boolean
}

/** Grok's folder-trust question: its request id in Hyper, Grok's id and words. */
export type TrustQuestion = {
  request: string
  vendorId: string | number
  folder: string
  gates: string[]
  raw: JsonValue
}

export type SavedHeld = { id: string; items: HeldItem[] }

/** One auto-compaction Grok has started and not finished. */
export type Compaction = { attemptId: string; turnId: string | null }

export type SteerTrack = {
  commandId: string
  text: string
  /** The id sent as `interjectionId`, which Grok's notice echoes. */
  interjectionId?: string
  outcome: 'pending' | 'accepted' | 'missed'
  delivered: boolean
}

/** A failure Grok reported in an update, before the prompt result. */
export type Cause = {
  error: unknown
  raw: unknown
  agentResult: string | null
}

type Turn = {
  id: string
  items: number
  open: OpenItem | null
  interruptReason: 'stop' | 'follow-up' | null
  cause: Cause | null
  /** Grok opened this turn. A sent prompt uses the command id and leaves this false. */
  vendor: boolean
  /** Vendor prompt id seen on this turn's updates, before the result. */
  vendorPromptId: string | null
  /**
   * Every prompt id Grok used while this turn was open. An interject can
   * mint a second one before the result. All of them end with this turn.
   */
  seenPrompts: Set<string>
  /**
   * This turn's own `turn_completed` has arrived. A helper that finishes
   * after that is not inside the total. One that finished before is.
   */
  usageClosed: boolean
  /**
   * Grok's own prompt for a turn it started, from the queue's
   * `runningText`, until the echo or the turn's first other frame shows it.
   */
  promptText: string | null
  /** This vendor turn's prompt was emitted as its user message. */
  promptShown: boolean
}

export type State = {
  startup: Startup
  folder: string
  settings: SessionSettings
  /** Hyper's session id, used for plan ids. Not Grok's. */
  hyperSessionId: string
  sessionId: string | null
  /**
   * Vendor model id waiting for Grok's `session/set_model` answer.
   * Null when nothing was asked, Grok has answered, or this journal
   * already ran a prompt without that call.
   */
  modelPending: string | null
  /**
   * The model `session/new` or `session/resume` said this process is on.
   * Null when that reply named none. Not saved on the turn body: a
   * continue rebuilds after the handshake.
   */
  modelReported: string | null
  /**
   * Grok's refusal of `session/set_model`. The prompt that was waiting
   * fails with it. The session stays open so the model can be changed.
   */
  modelError: Failure | null
  /** The confirm request has been emitted. A later prompt must not cancel it. */
  modelConfirmSent: boolean
  /**
   * A resume is waiting on `session/set_model` before it is confirmed.
   * A refusal does not confirm.
   */
  resumeAwaitingModel: boolean
  /**
   * The initialize in this record carried the mark, or a saved body did.
   * Absent means the older reading: work Grok starts is not its own turn.
   */
  ownTurns: boolean
  resumeId: string | null
  incarnation: Incarnation
  nodeBinary: string
  socketRoot: string | undefined
  tools: DeclaredToolSet
  toolChange: {
    id: string
    previous: DeclaredToolSet
    tools: DeclaredToolSet
  } | null
  liveTools: boolean
  /** Tool-call ids already shown by the host socket, so Grok's copy stays raw. */
  hosted: Record<string, true>
  socket: ToolSocketState
  turn: Turn | null
  endedTurnId: string | null
  /**
   * Vendor prompt id to the Hyper turn that already ended, oldest first.
   * Only the last few are kept: a late update names a prompt that just ended.
   */
  endedPrompts: Map<string, string>
  /** Grok's folder-trust question while it is open. */
  trustQuestion: TrustQuestion | null
  /** Held work: what frames say once and a later frame needs. */
  work: GrokWork
  /**
   * Grok's prompt number for each Hyper turn, from the `promptIndex` it
   * echoes when a prompt starts (`x.ai/userMessageEcho`). A fork through a
   * turn names it as `targetPromptIndex`. A turn with no number is not
   * forked at an earlier point.
   */
  promptIndexes: Record<string, number>
  /** The parent prompt Grok's queue last said is running. Not saved. */
  running: string | null
  /** That queue notice's `runningText`. Not saved. */
  runningText: string | null
  /** Each model's context window from Grok's model list (`totalContextTokens`). */
  contextWindows: Record<string, number>
  /** A window `model_changed` named (`context_window_selection`), if any. */
  windowSelection: number | null
  /** Usage from `turn_completed`, emitted when the prompt result arrives. */
  pendingUsage: GrokTurnUsage | null
  /**
   * Open auto-compaction. A turn can end before Grok finishes it, so the
   * attempt rides on the body and a reattach finishes the same one.
   */
  compaction: Compaction | null
  /** Commands that asked for a compaction (`compact()`), by command id. */
  compactCommands: Record<string, true>
  /**
   * The command whose `_x.ai/compact_conversation` is still unanswered, and
   * whether its compaction was shown yet. Rebuilt from the outbound bytes.
   */
  compactAsked: { commandId: string; shown: boolean } | null
  rpc: Record<string, string>
  /**
   * Fork command ids whose reply was already reported. The request id is
   * `fork/` plus that id, slashes included, so the reply does not need
   * `rpc`. Not saved.
   */
  forkAnswers: Set<string>
  toolsSeen: ReturnType<typeof freshToolMemory>
  /** Known sub-agents, keyed by the child session id. */
  helpers: Record<string, Helper>
  /**
   * Updates for a child session that arrived before its spawn notice,
   * in the order Grok sent them.
   */
  held: Record<string, HeldItem[]>
  /**
   * Open approvals and questions, rebuilt by replaying the request.
   * Not part of the turn body. `questions` are an ask's question texts, by
   * position: Grok keys its answers by them.
   */
  pending: Record<
    string,
    {
      vendorId: string | number
      turnId: string | null
      helperId?: string
      /** Set when the wake asked, so it is not one of the child's own requests. */
      wake?: true
      questions?: string[]
      /** Grok's folder-trust question: answered with `{ outcome }`. */
      folderTrust?: true
      /** Plan exit or an MCP form: answered with its own reply shape. */
      fixed?: 'plan' | 'elicit'
    }
  >
  /**
   * Steers sent as `_x.ai/interject`, rebuilt from the outbound bytes.
   * The reply accepts one. The interjection notice delivers it.
   * A steer leaves the map when it is missed, or when it is accepted and
   * delivered. While any remain, the turn ends unsettled.
   */
  steers: Record<string, SteerTrack>
  /**
   * A sent prompt written while Grok's own turn was open.
   * It becomes a turn when that one ends. Replay rebuilds it from the
   * outbound bytes, so it is not part of the saved body.
   * Its reply is held in `early` under the command id.
   */
  deferred: { commandId: string; anchor: HeldAnchor } | null
  /**
   * Sent prompts Grok has not run yet, by the prompt id each carries
   * (`_meta.promptId`), in the order written. Grok queues a prompt under
   * that id and names it on every frame of its turn and on its reply, so
   * each opens as its command's turn when Grok runs it. Replay rebuilds
   * the map from the outbound bytes, so it is not part of the saved body.
   */
  queued: Map<string, { commandId: string; anchor: HeldAnchor }>
  /**
   * Frames that arrived before their turn opened, keyed by prompt id or
   * by the prompt RPC's command id. Drained once when that turn opens.
   * Replay rebuilds the map. A prompt result keeps the replay boundary
   * where it is.
   */
  early: Record<
    string,
    {
      anchor: HeldAnchor
      value: JsonValue
      replayFrom: { seq: number; byteOffset: number } | null
      result?: true
    }[]
  >
  decoders: { in: DecoderState; out: DecoderState }
}

export type Body = {
  sessionId: string | null
  endedTurnId: string | null
  endedPrompts?: Record<string, string>
  /** Grok's folder-trust question while unanswered, to open it again on takeover. */
  folderTrust?: TrustQuestion
  /** Held work the frames won't repeat (schedules, helper tasks, fires). */
  work?: GrokWorkMemo
  /** Grok's prompt number per Hyper turn. Absent: none known. */
  promptIndexes?: Record<string, number>
  contextWindows?: Record<string, number>
  windowSelection?: number
  compaction?: Compaction
  compactCommands?: Record<string, true>
  socket: ToolSocketState
  /** Sub-agents still relevant after this turn, including ones that finished. */
  helpers?: SavedHelper[]
  /** Tool calls that were open when the turn settled. */
  tools?: SavedToolMemory
  /** Child frames still waiting for a spawn notice. */
  held?: SavedHeld[]
  /** Present only when this host started the agent. Absent keeps the old reading. */
  ownTurns?: true
  /** This process answered method not found. Absent tries the next change. */
  liveTools?: false
}

export type Frame = {
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}

/** The two answers Grok's folder-trust question takes, and what each sends. */
export const folderTrustChoice = { trust: 'trust', decline: 'decline' } as const

/**
 * `trust` grants (Grok saves it in the person's trust store); any other
 * outcome is a decline (seen in Grok 1.0.116; undocumented).
 */
export const folderTrustOutcome: Record<string, string> = {
  [folderTrustChoice.trust]: 'trust',
  [folderTrustChoice.decline]: 'declined'
}

export const bytes = (value: unknown): Uint8Array =>
  Buffer.from(`${JSON.stringify(value)}\n`)

export const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

export const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

export const choice = (settings: SessionSettings, id: string): unknown => {
  const nested = record(settings['settings'])
  return nested === null ? settings[id] : nested[id]
}

export const rpcKey = (id: string | number): string => JSON.stringify(id)

export type OfferedChoice = {
  id: string
  origin: 'request'
  scope: 'once' | 'session' | 'saved' | 'vendor'
  remembers?: string
} & (
  | { effect: 'approve'; takesNote?: never }
  | { effect: 'decline'; takesNote?: true }
)
