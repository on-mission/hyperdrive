import type { CommandList } from '../events/commands.js'
import type {
  GoalResult,
  HeldWork,
  HeldWorkKind,
  ImageRef,
  MessageRole,
  TurnOutcome
} from '../events/schema.js'
import type { ResourceRead, ToolCallResult } from '../events/tool-ui.js'

// THE PROVIDER CONTRACT
// What a provider author writes. Every member is required.
//
// During a turn we are only listening, so the listening part of a provider
// is a fold over ONE ordered stream (the record: agent bytes, our writes,
// write outcomes, our notes). Any version of it can rebuild its own state
// at any moment by re-reading the record. That is what lets new provider
// code take over mid-turn, and lets ANY host version attach to any agent.
//
// The provider never performs I/O. It DECLARES what should happen next
// (send these bytes, arm this timer, show this event). The session
// manager records each declaration and carries it out. Protocol
// sequencing (startup handshakes, request ids, replies the vendor needs
// immediately) stays with the provider; side effects stay with the manager.
//
// Purity: the type cannot force it (a body can still call Date.now()).
// Lint bans clocks, randomness and I/O in provider fold code, and CI
// replays every fixture twice and across bundle versions. "Pure"
// means same input → same output; it may use mutable state internally.
//
// For an SDK harness, the SDK runs
// in a small worker process of ours, which the keeper launches like any
// other agent program. The worker's stdio protocol IS the vendor protocol
// for this contract. It must report everything as frames, including the
// disposition of every reply we give it (accepted / rejected / cancelled),
// so the record is complete. An SDK version change is a new agent
// process, like a CLI version change.

import type { JsonObject } from '../events/json.js'
import type { AskEvent, QuestionReply } from '../events/question-answers.js'
import type {
  DeclaredToolSet,
  Failure,
  JsonValue,
  ProviderId,
  SessionEventInput,
  SessionId,
  SessionSettings
} from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { LaunchSpec } from '../keeper/port.js'
import type {
  ConnectionId,
  Incarnation,
  MessageAnchor,
  RecordEntry,
  RequestId,
  Seq,
  SourceKey
} from '../keeper/record.js'
import type { Diagnostic } from '../manager/public.js'
import type { HistoryFileReader, HistoryRecord } from '../usage/history.js'
import type { ModelMapping, ModelVariant } from './catalogue.js'
import type {
  ProviderAccount,
  ProviderModels,
  ProviderSupport
} from './index.js'
import type { InstallStart, ResolvedProviderSetup } from './setup.js'

/** A harness that any Hyper consumer can supply as a plain object. */
export interface Provider<
  State = unknown,
  Body extends JsonValue = JsonValue,
  Method extends string = string
> {
  /** Stable name a session saves to find this provider on reopen. */
  readonly id: string
  /** The name a consumer shows for this provider. */
  readonly displayName: string
  /** The company or project behind the harness. */
  readonly company: string
  /** Capabilities the provider reports to consumers. */
  readonly support: ProviderSupport
  /**
   * How the driver accepts several queued messages in one dispatch.
   * The driver writes one operation and confirms the shared command ID.
   */
  readonly queuedPromptFormat?: QueuedPromptFormat
  /**
   * The harness's own rule for a message that runs one of its commands or
   * skills: true when it would dispatch this text as a command were it sent
   * alone. The session manager sends such a queued message as a turn of its
   * own, in queue order, and never in one request with other messages.
   * Absent: no rule, and queued messages are sent together as
   * `queuedPromptFormat` allows.
   */
  startsCommand?(text: string): boolean
  /** How to launch and speak to this harness. */
  readonly agent: ProviderAgent<State, Body>
  /**
   * Receive what the session manager chose: the Node that runs helper
   * programs, and the consumer's report function, for a problem no call
   * returns. It does nothing when the consumer gave none. A provider never
   * writes to the process's own stdout or stderr.
   */
  configure?(input: {
    readonly nodeBinary: string
    readonly report: (diagnostic: Diagnostic) => void
  }): void
  /** Install offer and optional install actions. */
  readonly setup?: ProviderSetup
  /** Account evidence and explicitly available account operations. */
  readonly account: ProviderAccount<Method>
  /** Optional model catalogue and model-name reader. */
  readonly models?: Partial<ProviderModels> & {
    parseModelId?: ModelMapping<ModelVariant>['parse']
  }
  /** The harness's commands and skills. Required when `support.commands` is not false. */
  readonly commands?: ProviderCommands
  /** Release what this provider's services hold when the manager closes or detaches. The provider can be used again. */
  close?(): Promise<void>
  /** Optional reader for usage the harness saved itself. */
  usageHistory?: () => HistoryFileReader
  /** Called after an owned scratch agent stops. Preserve its usage before deleting it. */
  deleteScratch?(input: {
    vendorSessionId: string
    settings: SessionSettings
    nodeBinary: string
    preserveUsage: (records: readonly HistoryRecord[]) => Promise<void>
  }): Promise<'deleted' | 'skipped'>
}

export type BuiltInProvider<
  State = unknown,
  Body extends JsonValue = JsonValue,
  Method extends string = string
> = Provider<State, Body, Method> & {
  readonly account: ProviderAccount<Method>
  readonly setup: Required<ProviderSetup>
  readonly models: ProviderModels & {
    parseModelId?: ModelMapping<ModelVariant>['parse']
  }
  close(): Promise<void>
}

/** A provider of any harness. */
export type AnyProvider = Provider
/** Provider author's contract: every known method needs a decision. */
export type StrictProvider<
  Method extends string,
  State = unknown,
  Body extends JsonValue = JsonValue
> = Provider<State, Body, Method>

/**
 * For a harness that can be asked for its commands and skills. One that only
 * announces its list to a running session gives `agent.announcedCommands`
 * instead. Either way: one entry per harness row, in the harness's order,
 * only the fields the harness gave, and the harness's original answer as
 * `raw`.
 */
export interface ProviderCommands {
  /**
   * Ask the harness for a folder's list, in a process of the provider's own
   * that ends with the call and creates no conversation in the harness.
   * `settings` are a session's own, when the list is for that session: start
   * the process the way the session's agent is started.
   */
  list(input: {
    folder: string
    settings?: SessionSettings
    signal: AbortSignal
  }): Promise<CommandList>
}

export const findProvider = (
  providers: readonly AnyProvider[],
  id: string
): AnyProvider | undefined => {
  let found: AnyProvider | undefined
  for (const provider of providers) {
    let name: string | undefined
    try {
      name = provider?.id
    } catch {
      continue
    }
    if (name !== id) continue
    if (found !== undefined)
      throw new HyperFailure(
        'invalid-request',
        'Two providers use the same id.',
        { provider: id }
      )
    found = provider
  }
  return found
}

/** A provider's install steps. */
export interface ProviderSetup {
  /** Read the install offer without installing the harness. */
  read(
    signal: AbortSignal
  ): ResolvedProviderSetup | Promise<ResolvedProviderSetup>
  /** Install the harness when the consumer requests it. */
  install?(options?: { signal?: AbortSignal }): Promise<InstallStart>
  /** Cancel a requested install. */
  cancelInstall?(input: { runId: string }): Promise<void>
}

/** How to launch a harness and speak to it. */
export interface ProviderAgent<State, Body extends JsonValue> {
  /** Check that requested settings can be encoded before a session changes. */
  checkSettings?(input: {
    model: string
    settings: Readonly<Record<string, string | boolean>>
  }): void
  /** Build the executable, arguments and environment at launch time. */
  launchSpec(input: StartInput<Body>): LaunchSpec | Promise<LaunchSpec>
  /** Rebuild protocol state from the ordered agent record. */
  readonly fold: Fold<State, Body, StartInput<Body>>
  /** Translate a command into bytes or notes for the record. */
  readonly driver: Driver<State, EncodedAction>
  /** Read the state saved at the end of a settled turn. */
  readonly turnEnd: TurnEndCodec<Body>
  /** Saved evidence that a submitted prompt belongs to a completed turn. */
  recoveredPromptStarts?(
    state: State
  ): readonly { commandId: string; turnId: string }[]
  /** Raise when changing turn IDs, request IDs, source keys, worker frames or tool relays incompatibly, or takeover may make approvals unanswerable or repeat tools. */
  readonly takeoverVersion: number
  /** Set this if the harness may accept a steer and never report it again; Stop then doesn't wait for it once the interrupted turn has ended. */
  readonly steerMayStaySilent?: boolean
  /** How this running incarnation accepts a change to the consumer's tools. */
  hostToolChanges?(input: {
    readonly body: JsonValue
    readonly state: State
    readonly takeoverVersion?: number
  }): 'live-now' | 'next-message' | 'restart'
  /**
   * The commands and skills the running agent last announced, read from its
   * fold state. Pure. For a harness that announces its list and cannot be
   * asked. `pending`: the agent is still starting and its announcement is
   * to come. Null: none is known and none is coming, as when this fold took
   * over an agent whose announcement it never read.
   */
  announcedCommands?(state: State): CommandList | 'pending' | null
  /**
   * Set when the running agent can be asked for its commands and skills:
   * the driver encodes `list-commands` and the fold reports the answer as
   * `commands-result`. The command is a read: its bytes are written and
   * nothing is saved. `always`: a session's agent is started to be asked.
   * `when-running`: a session whose agent is not running is answered by
   * `commands.list` with the session's settings, and its agent stays stopped.
   */
  readonly asksCommands?: 'always' | 'when-running'
  /** Where the native fork command must run, when the harness offers it. */
  readonly forkRunsIn?: 'source' | 'candidate'
  /** Whether a saved handle is usable only in the process that created it. */
  isProcessLocalResume?(resume: ResumeHandle): boolean
  /**
   * Goal calls the harness takes for a stopped conversation before it
   * resumes it (`StartInput.beforeResume`). Such a call on a stopped agent
   * starts the agent with it instead of resuming first. Absent: none.
   */
  readonly beforeResume?: readonly BeforeResume['command']['type'][]
  /**
   * Ends what the agent is running, before Hyper stops the agent. Hyper
   * stops an agent by ending the one command it launched and, on macOS and
   * Linux, that command's process group. Give this when the harness starts
   * work outside that group, such as shell commands in a group of their
   * own: they would keep running after the agent is gone, and nothing could
   * reach them then. Called each time Hyper stops a running agent of this
   * provider (close, stopEverything, stopAgent, deleteSession, restartAgent,
   * a provider switch), whether or not this host was driving it.
   */
  endRunningWork?(): EndRunningWork
}
/**
 * One request to the agent to end what it is running, and how to read its
 * answer. Hyper writes `bytes` on `connection`, then gives `ended` every
 * later record entry in order, and stops the agent once `ended` returns
 * true, the agent has exited, or the consumer's signal aborts. Hyper sets
 * no time limit of its own. The stop follows however the wait ends.
 */
export interface EndRunningWork extends Encoded {
  /**
   * Whether this entry shows the work has ended, or that this agent cannot
   * end it (one launched before the provider had this step). May keep state
   * between calls: a chunk can end partway through a message.
   */
  ended(entry: RecordEntry): boolean
}

/** The harness's answer to a settings change. */
export type SettingsResult =
  | { readonly kind: 'applied'; readonly reported: SessionSettings }
  | {
      readonly kind: 'refused'
      readonly error: JsonValue
      readonly failure?: Failure
    }

export type HostToolsResult =
  | { readonly kind: 'applied' }
  | { readonly kind: 'failed'; readonly failure: Failure }

export type ForkSupport = {
  readonly runsIn?: 'source' | 'candidate'
  readonly latest: boolean
  readonly throughTurn: boolean
  readonly ephemeral: boolean
}

/** Where to fork a conversation. */
export type ForkPoint =
  | { readonly kind: 'latest' }
  | {
      readonly kind: 'through-turn'
      /** The turnId saved in turn.started, passed through without changes by the host. */
      readonly turnId: string
    }

export type CommandsResult = CommandList | { readonly refused: Failure }

/** The harness's answer to a `read-resource` command. */
export type ResourceResult = ResourceRead | { readonly refused: Failure }

/** The harness's answer to a `call-tool` command. */
export type ToolCallAnswer = ToolCallResult | { readonly refused: Failure }
/**
 * A request about the work the harness is holding, sent to the running
 * agent with the `work` command. `cancel` calls the harness's own cancel;
 * `reorder`, `edit` and `start` are the harness's own controls for its
 * queued messages, offered only where `support.work.queuedControls` lists
 * them.
 */
export type WorkRequest =
  | { readonly op: 'list' }
  | { readonly op: 'cancel'; readonly workId: string }
  /** The harness's own "cancel everything", where that is all it offers. */
  | { readonly op: 'cancel-all' }
  | { readonly op: 'read-output'; readonly workId: string }
  | { readonly op: 'reorder'; readonly workIds: readonly string[] }
  | { readonly op: 'edit'; readonly workId: string; readonly text: string }
  | { readonly op: 'start'; readonly workId: string }

/** A task's output, as the harness gives it. */
export type WorkOutput = {
  readonly output: string
  /** The whole output's size in bytes, when the harness says. */
  readonly totalBytes?: number
  /** True when the harness says it sent only part of it. */
  readonly truncated?: boolean
}

/** The harness's answer to a `work` command. */
export type WorkResult =
  | { readonly op: 'list'; readonly work: readonly HeldWork[] }
  | { readonly op: 'read-output'; readonly output: WorkOutput }
  | {
      readonly op: 'cancel' | 'cancel-all' | 'reorder' | 'edit' | 'start'
      /** The harness's own reply, unchanged. */
      readonly raw: JsonValue
    }
  | { readonly refused: Failure }

export type ForkResult =
  | { readonly resume: ResumeHandle }
  | { readonly refused: Failure }

/** The vendor's own handle for a conversation (Codex thread id, Claude session id). */
export type ResumeHandle = {
  readonly vendorSessionId: string
  readonly extra?: JsonValue
}

// ---------------------------------------------------------------------------
// Listening and deciding: the fold

/** Reads the record and says what happened. */
export interface Fold<
  State,
  Body extends JsonValue,
  Start extends StartInput<Body> = StartInput<Body>
> {
  /**
   * The state at the start of a record.
   *   mode 'new':    a brand-new conversation. `out` declares the opening
   *                  sends (e.g. Codex `initialize`).
   *   mode 'resume': a new agent process for an existing conversation.
   *                  `out` declares the resume sends (Codex `initialize`,
   *                  then `thread/resume` once the reply arrives). The
   *                  resume sends re-declare everything the vendor was told
   *                  at start that it doesn't persist itself, e.g. Grok's
   *                  MCP server entry for our tool socket goes on
   *                  session/resume and session/load too, not only
   *                  session/new.
   *   mode 'continue': rebuilding from a settled turn end within the SAME
   *                  process. No sends: the process is already running.
   * Startup is a state machine driven by replies in the record, so a host
   * that attaches halfway through a handshake simply continues it.
   */
  initial(input: Start): {
    state: State
    out: readonly FoldOutput<Body>[]
  }

  /**
   * Fold one record entry in. Pure.
   * The manager calls this identically while catching up and while live:
   * the fold cannot tell the difference and must not need to. What the
   * manager DOES with the outputs differs (manager.ts, the pump): while
   * catching up, nothing is sent, armed, run or shown; only state is built.
   * The first entry after a settled end receives startByte set to
   * replayFrom.byteOffset, with the original entry bytes, so a chunk that ended one turn and began the
   * next is never applied twice.
   */
  apply(
    state: State,
    entry: RecordEntry,
    ctx: FoldContext
  ): { state: State; out: readonly FoldOutput<Body>[] }
}

/**
 * A goal call the harness takes for a stopped conversation before it
 * resumes it, so the call starts no goal work.
 */
export type BeforeResume = {
  readonly commandId: string
  readonly command: Extract<Command, { type: 'pause-goal' | 'clear-goal' }>
}

/** The same session facts are passed to launch and replay. */
export type StartInput<Body extends JsonValue> = {
  readonly sessionId: SessionId
  /**
   * With `mode: 'resume'` only, to an agent that lists the command in its
   * `beforeResume`: send this command before resuming the conversation and
   * answer it with `goal-result`, as if it had been encoded.
   */
  readonly beforeResume?: BeforeResume
  readonly incarnation: Incarnation
  /** Active turn already committed by the previous host, if any. */
  readonly activeTurnId?: string | null
  /** Keeper's socket directory, supplied by the session manager. */
  readonly socketRoot?: string
  /** Node executable Hyper uses for its helper programs. */
  readonly nodeBinary: string
  /** Working folder for the agent process. */
  readonly folder: string
  readonly settings: SessionSettings
  readonly tools: DeclaredToolSet
} & (
  | { readonly mode: 'new' }
  | {
      readonly mode: 'resume'
      readonly resume: ResumeHandle
      readonly body: Body | null
    }
  | {
      readonly mode: 'fork'
      readonly source: ResumeHandle
      readonly point: ForkPoint
      readonly ephemeral?: boolean
    }
  | { readonly mode: 'continue'; readonly body: Body }
)

/** The only "outside" facts a fold may use. All derived from the record. */
export interface FoldContext {
  readonly incarnation: Incarnation
  /**
   * The first entry after a settled end may begin partway in:
   * `startByte` is where this fold should start reading `entry.bytes`.
   * Offsets passed to anchorAt stay absolute within the entry.
   */
  readonly startByte: number
  anchorAt(absoluteByteOffset: number): MessageAnchor
}

export type SteerOutcome = 'accepted' | 'missed'

/** One thing a fold reports or asks Hyper to do. */
export type FoldOutput<Body extends JsonValue> =
  | {
      readonly type: 'host-tools-result'
      readonly commandId: string
      readonly tools: DeclaredToolSet
      readonly result: HostToolsResult
    }
  | {
      readonly type: 'settings-result'
      readonly commandId?: string
      readonly result: SettingsResult
    }
  | {
      readonly type: 'steer-result'
      readonly commandId: string
      readonly outcome: SteerOutcome
    }
  | {
      readonly type: 'steer-queued'
      readonly commandId: string
      readonly turnId?: string
      readonly stopIds?: readonly string[]
    }
  | { readonly type: 'steer-cancelled'; readonly commandId: string }
  | {
      readonly type: 'steer-unknown'
      readonly commandId: string
      readonly failure: Failure
    }
  | {
      readonly type: 'steer-delivered'
      readonly commandId: string
      /** The turn that actually took the message, if different from its handover turn. */
      readonly turnId?: string
      readonly images?: readonly ImageRef[]
    }
  | {
      readonly type: 'fork-result'
      readonly commandId: string
      readonly result: ForkResult
    }
  /**
   * The harness took a goal command (`set-goal`, `pause-goal`,
   * `resume-goal`, `clear-goal`): the goal it answered with, null when it
   * answered with none, and the turn the request ran as, where it is one.
   * Or the harness's refusal.
   */
  | {
      readonly type: 'goal-result'
      readonly commandId: string
      readonly result: GoalResult | { readonly refused: Failure }
    }
  /** The harness's answer to a `list-commands` command. */
  | {
      readonly type: 'commands-result'
      readonly commandId: string
      readonly result: CommandsResult
    }
  /** The harness's answer to a `read-resource` command. */
  | {
      readonly type: 'resource-result'
      readonly commandId: string
      readonly result: ResourceResult
    }
  /** The harness's answer to a `call-tool` command. */
  | {
      readonly type: 'tool-call-result'
      readonly commandId: string
      readonly result: ToolCallAnswer
    }
  /** The harness's answer to a `work` command. */
  | {
      readonly type: 'work-result'
      readonly commandId: string
      readonly result: WorkResult
    }
  /**
   * Show and store. The manager shows it only if the entry that PRODUCED
   * it (not the message it came from) is after the saved marker.
   * So a message that straddles the marker, or text released by a later
   * timer note, is shown exactly once. Within a turn, a key already shown
   * is skipped.
   */
  | {
      readonly type: 'event'
      readonly key: SourceKey
      readonly vendorItemId?: string
      readonly event: SessionEventInput
    }
  /** A vendor frame for raw diagnostics and history. It is never a public event. */
  | {
      readonly type: 'raw'
      readonly at?: number
      readonly key: SourceKey
      readonly frame: JsonValue
      readonly label?: string
    }
  /**
   * Output only ADDS to what's shown: deltas while an
   * item streams, then one `final` per vendor item id that SUPERSEDES the
   * item's earlier content. A display item never spans several vendor
   * items. So a newer fold can never repeat text already shown: at worst
   * it replaces an item with that item's final.
   */
  | {
      readonly type: 'final'
      readonly key: SourceKey
      readonly vendorItemId: string
      readonly event: SessionEventInput
    }
  /**
   * The agent is waiting on us. Answered by a Command, never by a fold
   * send. A request the fold answers itself (an automatic decline) is
   * never surfaced as request-opened.
   */
  | {
      readonly type: 'request-opened'
      readonly request: RequestId
      readonly what: OpenRequest
    }
  /**
   * CONTRACT: when a turn ends, the fold closes
   * every request that turn opened and nobody answered, with how:
   * 'turn-ended'. Codex 0.177.4 completes a turn with a tool call still
   * unanswered and never says so. A provider whose vendor drops requests
   * silently also arms a give-up timer at request-opened, using its
   * callback budget, and closes the request with 'abandoned' when it
   * fires. The manager never runs a tool or shows an approval for a
   * closed request.
   */
  | {
      readonly type: 'request-closed'
      readonly request: RequestId
      readonly how:
        | 'answered'
        | 'cancelled'
        | 'expired'
        | 'turn-ended'
        | 'abandoned'
    }
  /**
   * Protocol bytes the fold itself needs to send: the next startup step,
   * an automatic decline, "method not found". NOT answers to a user's
   * approval or a tool result: those are Commands.
   *
   * `actionId` is stable across replays and bundle versions, and unique
   * per occurrence: anything that recurs includes the vendor request id
   * it answers (Grok's allow/decline, r2). It is also the vendor request
   * id when the send is a request (JSON-RPC ids may be strings). The
   * manager writes it with opId(incarnation, actionId), so a repeat after
   * a crash is a keeper no-op.
   */
  | {
      readonly type: 'send'
      readonly actionId: string
      /** Automatic reply is discarded if this callback closes first. */
      readonly request?: RequestId
      readonly connection: ConnectionId
      readonly bytes: Uint8Array
    }
  /**
   * Wake me later. `afterMs` counts from the monoMs of the entry being
   * applied. When it fires, the manager appends `note` (exactly
   * these bytes) to the record; the fold sees it like any other entry.
   * A fold ignores a timer-fired note for a timer it does not have armed
   * (cancelled, or armed by a different bundle).
   */
  | {
      readonly type: 'arm-timer'
      readonly timerId: string
      readonly armedAt: MessageAnchor
      readonly afterMs: number
      readonly note: Uint8Array
    }
  | { readonly type: 'cancel-timer'; readonly timerId: string }
  /** Announces a turn or adds its command attribution once the vendor confirms it. */
  | {
      readonly type: 'turn-started'
      /** The original start can be earlier than the replay boundary. */
      readonly attributionOnly?: true
      readonly commandId?: string
      readonly turnId: string
      readonly helper?: true
    }
  /**
   * The harness rejected this prompt, or this continue, before it started a
   * turn. `failure` is the harness's reason, returned to the caller.
   */
  | {
      readonly type: 'prompt-rejected'
      readonly commandId: string
      readonly failure?: Failure
    }
  | { readonly type: 'vendor-session'; readonly resume: ResumeHandle }
  | {
      readonly type: 'resume-status'
      readonly status:
        | 'pending-first-turn'
        | 'confirmed'
        | 'missing'
        | 'unknown'
      readonly failure?: Failure
      /** Set only when the vendor explicitly rejected this prompt before executing it. */
      readonly promptNotStarted?: string
    }
  | {
      readonly type: 'reply-disposition'
      readonly request: RequestId
      /** When present, only this answer command received the disposition. */
      readonly commandId?: string
      readonly status: ReplyDisposition
      /** Original harness error when it refuses an answer. */
      readonly failure?: Failure
    }
  /**
   * The protocol is in a state this fold cannot continue from (a reply it
   * cannot match, a broken connection mid-handshake). The session stops
   * being driven and is reported with options; it never just stalls.
   */
  | {
      readonly type: 'problem'
      readonly failure: Failure
      readonly options: readonly 'restart-agent'[]
    }
  /**
   * `settled` only when the main turn AND every helper turn ended and
   * nothing is half-received. `replayFrom` is the first byte a fold
   * starting from `body` must read.
   * A turn settles at the vendor's own end-of-turn signal when it has one
   * (Grok stdio: the session/prompt result, 19-24 ms after turn_completed;
   * no quiet-period timer). Messages that arrive after it (Grok's summary
   * notifications ~2.3 s later) are display-only events for the ended turn
   * and never reopen it or move it back.
   */
  | {
      readonly type: 'turn-ended'
      readonly turnId: string
      readonly settled: false
    }
  | {
      readonly type: 'turn-ended'
      readonly turnId: string
      readonly settled: true
      readonly body: Body
      readonly replayFrom: { seq: Seq; byteOffset: number }
    }

/**
 * An approval's answer: the id of one of the request's choices; that id with
 * a note for the model, only for a choice that `takesNote`, or with content,
 * only for a choice with a `contentSchema`, each to be put unchanged into the
 * harness's own field for it; or the consumer's own JSON as `{ response }`,
 * sent as the harness's reply. Neither comes with a response.
 */
export type ApprovalAnswer =
  | string
  | {
      readonly choiceId: string
      readonly note: string
      readonly content?: never
      readonly response?: never
    }
  | {
      readonly choiceId: string
      readonly content: JsonObject
      readonly note?: never
      readonly response?: never
    }
  | {
      readonly response: JsonValue
      readonly choiceId?: never
      readonly note?: never
      readonly content?: never
    }

export type ReplyDisposition = 'accepted' | 'rejected' | 'cancelled' | 'late'

/** What the agent is waiting for. */
export type OpenRequest =
  | {
      readonly kind: 'approval'
      readonly origin: RequestOrigin
      /** Full public approval payload, including the subject and choices. */
      readonly subject: JsonValue
    }
  | {
      readonly kind: 'question'
      readonly origin: RequestOrigin
      /**
       * The `question` event: `questionId`, every question of the ask in
       * `questions`, and the harness's original `request`. Fill only the
       * fields the harness gave.
       */
      readonly question: AskEvent
      /** The harness reports whether it accepted an answer. */
      readonly confirmsAnswers?: true
    }
  | {
      readonly kind: 'tool-call'
      readonly origin: RequestOrigin
      /** The vendor's own call id (Codex callId, Claude tool_use id). */
      readonly callId: string
      readonly tool: string
      /** Selected consumer tool ID at the call’s record position; omit for legacy name lookup. */
      readonly toolId?: string
      /** Whether this tool was in the provider's effective set at this record position. */
      readonly available?: boolean
      readonly schemaVersion: number
      readonly input: JsonValue
    }

/** Which turn, helper thread and caller a request belongs to. Survives replay (Codex, Claude lanes r2). */
export interface RequestOrigin {
  readonly turnId: string | null
  readonly helperId: string | null
  /** Owning helper turn, distinct from the parent/root turn. */
  readonly owningTurnId?: string | null
  /** e.g. which subagent or tool invocation made the call, when the vendor says. */
  readonly caller: JsonValue | null
}

// ---------------------------------------------------------------------------
// Talking: the driver (commands that come from the user or the app)

/** Turns commands into the harness's bytes. */
export interface Driver<State, Action extends EncodedAction = Encoded> {
  /**
   * True: a pending handoff arrives beside a single prompt as its `context`,
   * and the driver sends it as an item of its own in front of the message.
   * Absent: Hyper puts the handoff in front of the prompt's text, with a
   * blank line between, so a driver that never reads `context` still
   * delivers it.
   */
  readonly handoffAsItem?: true
  /**
   * Bytes for one command. `commandId` is minted by the manager (for
   * answers and tool results it IS the RequestId). The manager saves the
   * command AND the returned Encoded[] together before the first write, so
   * after a crash it finishes the same bytes rather than re-encoding from
   * different state. Write i goes out as
   * opId.command(incarnation, commandId, i); any vendor request id is
   * derived from commandId and i. Replies echo the vendor's request id with
   * its exact type.
   * For a written steer, the fold reports accepted or missed while the agent
   * stays alive, even if the reply arrives after the owning turn ends.
   * A first prompt may wait for startup to finish. The pump retries its
   * encoding after folding more records and fails the wait if the agent ends.
   */
  encode(
    state: State,
    command: Command,
    commandId: string
  ):
    | readonly Action[]
    | { readonly refused: Failure }
    | { readonly wait: 'agent-ready' }
}

/**
 * A note reaches the fold as a record note `{ type: 'command-note',
 * commandId, note }`, before the command's later actions are written. When
 * Keeper refuses one of the command's writes outright, the fold is given a
 * record note `{ type: 'command-write-refused', commandId, action, code }`
 * instead of a write outcome, so state set by an earlier note can be undone.
 */
export type EncodedAction = Encoded | { readonly note: JsonValue }

export interface Encoded {
  readonly connection: ConnectionId
  readonly bytes: Uint8Array
}

/** An image a host tool returned, its bytes read: base64 `data`. */
export type HostToolImage = {
  readonly data: string
  readonly mediaType: string
}

export type HostToolResult = {
  readonly text: string
  readonly failed: boolean
  /** Sent to the harness after the text, in order. */
  readonly images?: HostToolImage[]
}

/** How a harness takes several messages in one request. */
export type QueuedPromptFormat = 'content-blocks'

/** One message of a batch. */
export type PromptMessage = {
  readonly messageId: string
  readonly text: string
  readonly images?: readonly ImageRef[]
  readonly role?: MessageRole
}

/** Two or more messages sent in one request. */
export type PromptBatch<Message = PromptMessage> = readonly [
  Message,
  Message,
  ...Message[]
]

/** One thing Hyper asks a driver to encode. */
export type Command =
  | {
      readonly type: 'prompt-batch'
      readonly messages: PromptBatch
      /** A pending handoff, as for a single `prompt`. */
      readonly context?: string
    }
  | { readonly type: 'set-host-tools'; readonly tools: DeclaredToolSet }
  /** Ask the running agent for its commands and skills. It starts no turn. */
  | { readonly type: 'list-commands' }
  /**
   * Read a resource from one of the agent's MCP servers with the harness's
   * own call. A read like `list-commands`: no turn, nothing saved; the fold
   * reports the answer as `resource-result`. Only sent to a provider whose
   * `support.toolUi.readResource` is true.
   */
  | {
      readonly type: 'read-resource'
      readonly server: string
      readonly uri: string
    }
  /**
   * Call a tool on one of the agent's MCP servers with the harness's own
   * call, for the consumer and not the model: no turn, nothing saved, and the
   * harness's own permission checks where it has them. The fold reports the
   * answer as `tool-call-result`. Only sent to a provider whose
   * `support.toolUi.callTool` is true.
   */
  | {
      readonly type: 'call-tool'
      readonly server: string
      readonly tool: string
      readonly arguments?: { readonly [key: string]: JsonValue }
    }
  /**
   * Ask the running agent about the work it holds, or use one of its own
   * controls for it. The fold reports the answer as `work-result`.
   */
  | { readonly type: 'work'; readonly request: WorkRequest }
  | {
      readonly type: 'fork'
      readonly point: ForkPoint
      readonly ephemeral: boolean
    }
  | {
      readonly type: 'prompt'
      readonly images?: readonly ImageRef[]
      readonly text: string
      /**
       * A pending handoff that goes with this prompt, given only to a driver
       * that declares `handoffAsItem`. Send it as an item of its own in front
       * of the message, where the harness takes several items; `text` is the
       * message as the consumer gave it.
       */
      readonly context?: string
      /** The message's role. Absent means a user's. */
      readonly role?: MessageRole
    }
  | {
      readonly type: 'steer'
      readonly images?: readonly ImageRef[]
      readonly text: string
      /** The message's role. Absent means a user's. */
      readonly role?: MessageRole
    }
  /**
   * Ask the harness to compact its own context, with its own trigger. The
   * provider writes a `compact-requested` note before the bytes when its fold
   * can't tell a requested compaction from the wire alone. Its compaction
   * events for this attempt carry `commandId` and `trigger: 'manual'`, and
   * its turn starts with this command's id (`turn-started.commandId`).
   * Refuse with `turn-running` where sending during a turn would end that
   * turn.
   */
  | { readonly type: 'compact'; readonly instructions?: string }
  /**
   * Carry on the session's last turn with no new message, on the harness's
   * own continue path. `turn` is that turn as Hyper recorded it. The fold
   * marks the turn that follows `startedBy: { kind: 'continue', turnId }`.
   * Refuse with kind `invalid-request` (and the harness's code in
   * `vendorCode`) when the harness has nothing to continue. Only sent to a
   * provider whose `support.continueTurn` is not false.
   */
  | {
      readonly type: 'continue'
      readonly turn: {
        readonly turnId: string
        readonly outcome: TurnOutcome
      }
    }
  /**
   * The consumer's goal calls, in the harness's own form: a call where the
   * harness has one, else its typed command as a turn. The fold answers
   * each with `goal-result` once the harness has taken it. Refuse with
   * `turn-running` where the request is a turn and one runs. Only sent to a
   * provider whose `support.goals` is not false, and only `pause-goal`,
   * `resume-goal` or a `tokenBudget` where the support says so.
   */
  | {
      readonly type: 'set-goal'
      readonly objective: string
      readonly tokenBudget?: number
    }
  | { readonly type: 'pause-goal' }
  | { readonly type: 'resume-goal' }
  | { readonly type: 'clear-goal' }
  | { readonly type: 'interrupt'; readonly reason?: 'stop' | 'follow-up' }
  /** An approval's answer. */
  | {
      readonly type: 'answer'
      readonly request: RequestId
      readonly answer: ApprovalAnswer
    }
  /**
   * A question's answer, `reply`: `answers` keyed by the ask's question ids
   * and `text`, the same answers as one text. Send the harness its own
   * answer shape built from `answers`, or `text` when the harness is
   * answered by a message. Or `{ declined: true }`: send the harness its own
   * way of saying no answer is coming; a harness that is answered by a
   * message gets nothing, and the provider closes the ask itself (a note its
   * fold reads, emitting a declined `question.answered` and
   * `request-closed`).
   */
  | {
      readonly type: 'reply'
      readonly request: RequestId
      readonly reply: QuestionReply
    }
  /** Also used for "interrupted, outcome unknown" (wording from the app). One path for every tool reply. */
  | {
      readonly type: 'tool-result'
      readonly request: RequestId
      readonly result: HostToolResult
    }
  /**
   * Settings that change what the FOLD decides (not just what the vendor
   * is told) are also written as a `settings` note before the command's
   * bytes, so replay sees the change at the same place.
   */
  /** Refuse with `restart-required` for settings the harness applies only at launch. */
  | { readonly type: 'set-model'; readonly settings: SessionSettings }

// ---------------------------------------------------------------------------
// Between turns: the turn-end body

/**
 * Hyper owns the envelope (manager.ts TurnEndRecord). The provider owns
 * the body: threads, settings it tracks, helper threads and background
 * tasks that outlive the turn, EVERY request still open (so it can be
 * shown again after deletion), the resume handle, decoder remainder.
 */
export interface TurnEndCodec<Body extends JsonValue> {
  /** Raise this when an older saved body would be misread by the new fold. */
  readonly bodyVersion: number
  /** Update the legacy-readable tool selection in a saved turn body. */
  withHostTools?(body: JsonValue, tools: DeclaredToolSet): JsonValue
  migrate(input: {
    fromVersion: number
    body: JsonValue
  }): Body | { readonly refused: Failure }
}
