import type { AskInput, AskResult } from '../conversation/ask.js'
import type { HandoffLimits } from '../conversation/format-handoff.js'
import type {
  HandoffResult,
  SwitchPlan,
  SwitchResult,
  SwitchSessionInput
} from '../conversation/handoff.js'
import type { ConversationItem } from '../conversation/items.js'
import type { RestoreInput } from '../conversation/restore.js'
import type {
  SummarizeInput,
  SummarizeRangeInput,
  SummarizeRangeResult
} from '../conversation/summarize.js'
import type { ConversationTurn } from '../conversation/turn-index.js'
import type { ConversationPart, ReadTurnsInput } from '../conversation/turns.js'
import type { CommandList, ListCommandsInput } from '../events/commands.js'
import type { JsonObject, JsonValue } from '../events/json.js'
import type {
  AccountLimits,
  AnswerResult,
  ApprovalResolved,
  CompactInput,
  CompactResult,
  ContinueTurnResult,
  GoalResult,
  PublicEntry,
  ReleaseQueueResult,
  RestoreResult,
  SendRoute,
  StopResult,
  SummarizeResult
} from '../events/schema.js'
import type {
  AnswerQuestionInput,
  DeclineQuestionInput,
  SendInput
} from '../events/send-input.js'
import type {
  ActiveFrom,
  ConversationCursor,
  SequencePosition,
  SubscriptionStop
} from '../events/sequence.js'
import type {
  ChangeSelectionInput,
  DeleteSessionInput,
  ForkSessionInput,
  ForkSessionResult,
  SessionListEntry,
  SessionView,
  StartSessionInput,
  SubscriberDrop,
  UnreadableSession
} from '../events/session-types.js'
import type {
  CallToolInput,
  ReadResourceInput,
  ResourceRead,
  ToolCallResult
} from '../events/tool-ui.js'
import type { TurnId } from '../events/turn-id.js'
import type { HistoryVersion } from '../events/values.js'
import type { LeftAtOpen } from '../host/left-at-open.js'
import type { Catalogue, ResolvedSelection } from '../providers/catalogue.js'
import type {
  ProviderStatus,
  ProviderUpdate,
  SignIn
} from '../providers/index.js'
import type {
  InstallStart,
  ResolvedProviderSetup,
  SignInRequest
} from '../providers/setup.js'
import type { UsageHistory } from '../usage/history.js'
import type { HyperVersions } from '../versions.js'
import type { SetHostToolsInput, SetHostToolsResult } from './tool-selection.js'
import type { ListWorkResult, WorkOutputResult, WorkReply } from './work.js'

/** What `subscribe()` takes. */
export type SubscribeInput = {
  sessionId: string
  /** Use `'end'` to subscribe from the current head without replay. */
  after: string | ConversationCursor | null
  raw?: boolean
  /**
   * Only entries of these types. The same list `read` takes. Live entries
   * are filtered the same way.
   */
  types?: readonly PublicEntry['type'][]
  /** Called with sequence admission metadata before any entries. */
  onPosition?: (position: SequencePosition) => void | Promise<void>
  onDrop?: (drop: SubscriberDrop) => void
}

/**
 * For the calls that stop agents. Before an agent is stopped, its provider
 * may ask it to end what it is running, and Hyper waits for the answer with
 * no time limit of its own. Aborting `signal` ends that wait, for every
 * agent the call is stopping; an already aborted signal skips it. The call
 * is not cancelled: each agent is then stopped as usual, and the call
 * returns as it would have. Without a signal the wait lasts until the agent
 * answers or exits.
 */
export type StopWait = { signal?: AbortSignal }

/**
 * Starts, controls and reads sessions. Get one from
 * `createSessionManager()`.
 */
export type SessionManager = {
  /**
   * How to install and sign in to a provider, with the install offer for
   * this machine. Changes nothing.
   */
  setup: (input: {
    provider: string
    signal?: AbortSignal
  }) => Promise<ResolvedProviderSetup>
  /** Installs a provider. `run.result` says how it ended. */
  install: (input: {
    provider: string
    signal?: AbortSignal
  }) => Promise<InstallStart>
  /** Cancels a running install. */
  cancelInstall: (input: { provider: string; runId: string }) => Promise<void>
  /**
   * Asks whether a newer version exists. Installs nothing. Null: the
   * provider cannot say.
   */
  checkForUpdate: (input: {
    provider: string
    signal?: AbortSignal
  }) => Promise<ProviderUpdate | null>
  /** Asks the provider now whether it is installed and signed in. */
  status: (input: {
    provider: string
    signal?: AbortSignal
  }) => Promise<ProviderStatus>
  /** Starts a sign-in and returns the link or code to show. */
  startSignIn: (
    input: SignInRequest & { provider: string; signal?: AbortSignal }
  ) => Promise<SignIn>
  /**
   * Hands a running sign-in what its vendor asks for after the link, such as
   * a code.
   */
  submitSignIn: (input: {
    provider: string
    inputs: Record<string, string>
    signal?: AbortSignal
  }) => Promise<void>
  /**
   * The provider's models and their options. `refresh` asks the provider
   * again.
   */
  listCatalogue: (input: {
    provider: string
    refresh?: boolean
    signal?: AbortSignal
  }) => Promise<Catalogue>
  /**
   * The user's whole usage of each provider with a history reader, read
   * from the vendors' own history files, with the part Hyper ran marked.
   * Reads those files only when called: asking the user first is the
   * caller's job.
   */
  usageHistory: (input: {
    timeZone: string
    since?: number
  }) => Promise<UsageHistory>
  /** The plan's limits, read now; null means there are no plan limits to report. */
  planLimits: (input: {
    provider: string
    signal?: AbortSignal
  }) => Promise<AccountLimits | null>
  /**
   * The commands and skills the harness lists, asked now; Hyper keeps no
   * copy. With `sessionId`: the session's list. A harness that only
   * announces its list to a running session (Grok, Antigravity) needs the
   * session's agent, which is started if it isn't running; no turn starts.
   * With `provider` and `folder`: a folder's list with no session, where
   * `support.commands.withoutSession` is true. Throws
   * `unsupported-by-provider` with capability `commands` when the provider
   * lists nothing, and `commands.withoutSession` when it cannot list
   * without a session.
   */
  listCommands: (input: ListCommandsInput) => Promise<CommandList>
  /**
   * Reads a resource, such as the page a tool call's `page` names, from one
   * of the session's MCP servers with the harness's own call, through the
   * session's running agent. No turn starts, the model sees nothing, and
   * nothing is recorded. Refused when the agent is not running: Hyper starts
   * none for it. Throws `unsupported-by-provider` with capability `toolUi`
   * when the provider has no such call.
   */
  readResource: (input: ReadResourceInput) => Promise<ResourceRead>
  /**
   * Calls a tool on one of the session's MCP servers with the harness's own
   * call, for a page and not the model, through the session's running
   * agent. The harness applies its own permission checks where it has
   * them; an approval it asks for arrives as any approval does. No turn
   * starts and nothing is recorded. Refused when the agent is not running.
   * Throws `unsupported-by-provider` with capability `toolUi` when the
   * provider has no such call.
   */
  callTool: (input: CallToolInput) => Promise<ToolCallResult>
  /**
   * The work the session's harness is holding: running tasks, schedules and
   * queued messages (see `HeldWork`). While the agent runs, the kinds the
   * harness can list (`support.work.list`) are asked of it now; every other
   * kind, and every kind while the agent is not running, comes from the
   * session's record: what the harness last reported and hasn't ended.
   * Never starts the agent: starting it can start held work. Throws
   * `unsupported-by-provider` with capability `work` when the provider
   * reports no held work.
   */
  listWork: (input: {
    sessionId: string
    signal?: AbortSignal
  }) => Promise<ListWorkResult>
  /**
   * Calls the harness's own cancel for one held item (`support.work.cancel`)
   * and returns its reply. The item's end arrives as `work.ended`. Needs the
   * session's agent running; Hyper doesn't start it, since starting can start
   * held work.
   */
  cancelWork: (input: {
    sessionId: string
    workId: string
    signal?: AbortSignal
  }) => Promise<WorkReply>
  /**
   * Calls the harness's own "cancel everything" (`support.work.cancelAll`),
   * for a harness that offers nothing finer. Needs the agent running.
   */
  cancelAllWork: (input: {
    sessionId: string
    signal?: AbortSignal
  }) => Promise<WorkReply>
  /** A task's output, as the harness gives it (`support.work.readOutput`). */
  readWorkOutput: (input: {
    sessionId: string
    workId: string
    signal?: AbortSignal
  }) => Promise<WorkOutputResult>
  /**
   * The harness's own controls for its queued messages, where
   * `support.work.queuedControls` lists them: `reorderWork` puts them in the
   * given order, `editWork` replaces one's text, `startWork` starts one now.
   * Each needs the session's agent running.
   */
  reorderWork: (input: {
    sessionId: string
    workIds: readonly string[]
    signal?: AbortSignal
  }) => Promise<WorkReply>
  editWork: (input: {
    sessionId: string
    workId: string
    text: string
    signal?: AbortSignal
  }) => Promise<WorkReply>
  startWork: (input: {
    sessionId: string
    workId: string
    signal?: AbortSignal
  }) => Promise<WorkReply>
  /**
   * Starts a session: one conversation with one agent in one folder. `prompt`
   * is its first message.
   */
  startSession: (input: StartSessionInput) => Promise<{ sessionId: string }>
  /** What `switchSession()` to this provider would do. Changes nothing. */
  planSwitch: (input: {
    sessionId: string
    provider: string
    model?: string
  }) => Promise<SwitchPlan>
  /**
   * Builds the text that would carry the conversation to another provider.
   * Changes nothing.
   */
  handoff: (input: {
    sessionId: string
    provider: string
    model?: string
    /**
     * `active`, the default, begins at the turn the harness last compacted
     * in, after its own summary when it gave one. `all` is everything the
     * conversation shows.
     */
    history?: 'active' | 'all'
    /**
     * How the text is shortened. What is left out has its default; `false`
     * leaves no turn out and cuts nothing.
     */
    limits?: HandoffLimits | false
    summary?: true | { words?: number | undefined }
  }) => Promise<HandoffResult>
  /**
   * Its return value carries the history version taken when the read began;
   * absent through an endpoint whose server predates it: not cacheable.
   */
  readTurns: (
    input: ReadTurnsInput
  ) => AsyncGenerator<
    ConversationPart,
    { historyVersion?: HistoryVersion; activeFrom?: ActiveFrom },
    undefined
  >
  /**
   * Reads a conversation, or the turns from `fromTurn` to `toTurn`, into
   * memory. For a long conversation use `read()` with `messages`, or
   * `readTurns()`.
   */
  readConversation: (input: {
    sessionId: string
    fromTurn?: TurnId
    toTurn?: TurnId
  }) => Promise<{
    /** Use items for the conversation. turns is a short overview. */
    turns: ConversationTurn[]
    items: ConversationItem[]
    /** The history version taken when the read began (see readTurns). */
    historyVersion?: HistoryVersion
    /** Where the active conversation begins. Absent through an endpoint whose server predates it. */
    activeFrom?: ActiveFrom
  }>
  /**
   * Asks a side question: with the conversation's context, and without
   * changing it. It is asked in a temporary fork that is deleted afterwards,
   * or in a temporary new conversation given the handoff text where the
   * conversation can't be forked. A stopped agent is not started for it.
   * Refused with `turn-running` while the
   * session is busy. The fork has the session's tools and folder; a host tool
   * it calls gets this session's id and `turnId: null`. Throws when it asks a
   * question or for permission.
   */
  ask: (input: AskInput) => Promise<AskResult>
  /**
   * Moves the session to another provider. It is refused, with nothing
   * changed, until the switch is logged; once it is, it resolves. A handoff
   * the destination provider could not take yet is `delivery: pending`: it goes out
   * before the next message, and a later switch, back included, replaces
   * it. `throughEventId` is the last entry the handoff depends on
   * (`Handoff.through`); a different one now means it is stale.
   */
  switchSession: (input: SwitchSessionInput & StopWait) => Promise<SwitchResult>
  /**
   * Copies the conversation into a new session, through a finished turn or
   * as it stands now.
   */
  forkSession: (input: ForkSessionInput) => Promise<ForkSessionResult>
  /**
   * Writes a summary of part of the conversation and returns it. Changes
   * nothing.
   */
  summarizeRange: (input: SummarizeRangeInput) => Promise<SummarizeRangeResult>
  /** Replaces part of the conversation with a summary. */
  summarize: (input: SummarizeInput) => Promise<SummarizeResult>
  /** Takes the conversation back to an earlier turn. */
  restoreTo: (input: RestoreInput) => Promise<RestoreResult>
  /**
   * Changes which of the app's tools the session has, in the same
   * conversation.
   */
  setHostTools: (input: SetHostToolsInput) => Promise<SetHostToolsResult>
  /** Stops the session's agent and deletes the session. */
  deleteSession: (input: DeleteSessionInput & StopWait) => Promise<void>
  /** Changes the session's model, settings or harness options. */
  changeSelection: (input: ChangeSelectionInput) => Promise<ResolvedSelection>
  /**
   * Sends one message: it answers the open question, steers the running
   * turn, or hands over a prompt, and returns what is known. One sent with
   * `queue` true only ever returns `queued`, at once. Repeating the same
   * `commandId` with the same input never sends it twice; a prompt's route
   * can advance from queued to handed-over to started as evidence arrives.
   */
  send: (input: SendInput) => Promise<SendRoute>
  /**
   * When each session's last turn ran, and whether Hyper cut it off. A
   * snapshot from opening the data folder, read from the logs.
   */
  leftAtOpen: () => Promise<readonly LeftAtOpen[]>
  /**
   * Interrupts the open turn and returns `stopped`, or `idle` when there
   * was none. A repeat of the same `commandId` returns the first result.
   */
  stop: (input: {
    sessionId: string
    commandId?: string
  }) => Promise<StopResult>
  /**
   * Clears Stop and reopen/failure holds so waiting queued messages can
   * deliver again, returning `released` or `idle` when nothing was held.
   * Never sends a message or answers an open question.
   */
  releaseQueue: (input: {
    sessionId: string
    commandId?: string
  }) => Promise<ReleaseQueueResult>
  /**
   * Asks the harness to carry on the session's last turn with no new
   * message, on the harness's own continue path. The work is a new turn with
   * no user message, whose `turn.started` carries
   * `startedBy: { kind: 'continue', turnId }`. Resolves as a send that starts
   * a turn does: `handed-over` or `started`. It releases a Stop hold once
   * that turn has begun, so waiting messages follow it.
   *
   * Refused with `unsupported-by-provider` (capability `continueTurn`) when
   * the provider has no continue, and with `invalid-request` when a turn is
   * running, a question or approval is open, the session has no turn, or the
   * harness says there is nothing to continue (its own code in
   * `vendorCode`). After a refusal nothing has changed. A repeat of the same
   * `commandId` returns the first outcome and never continues twice. Hyper
   * never calls this itself.
   */
  continueTurn: (input: {
    sessionId: string
    commandId?: string
  }) => Promise<ContinueTurnResult>
  /**
   * Gives the session a goal, which starts work: the harness keeps working
   * toward the objective until it judges it met. Where the harness takes a
   * goal as a typed command (`support.goals.setStartsTurn`) the request is a
   * turn of its own and the work happens in it; where it starts turns by
   * itself (`acrossTurns`) they are recorded as `startedBy: vendor`.
   * Resolves once the harness has taken the request, not when the goal
   * ends. No message is recorded. `objective` is passed as given; empty is
   * `invalid-request`. Refused with `invalid-request` (refusal
   * `turn-running`) while a turn runs or a question is open, and with
   * `unsupported-by-provider` (capability `goals`, or `goalTokenBudget` for
   * a `tokenBudget` the harness can't take). A goal that already exists is
   * the harness's to replace or refuse. After Stop a goal may still be
   * active, and the next message resumes it; starting a stopped agent whose
   * harness pursues goals across turns (`send()`, a restart, a relaunch)
   * may restart the loop. A repeat of the same `commandId` returns the first
   * result and sends nothing twice.
   */
  setGoal: (input: {
    sessionId: string
    objective: string
    tokenBudget?: number
    commandId?: string
  }) => Promise<GoalResult>
  /**
   * Pauses the session's goal: kept, not pursued. A running turn finishes.
   * Refused with `unsupported-by-provider` (capability `goalPause`) where
   * the harness has no pause. Otherwise as `setGoal()`, at any time.
   */
  pauseGoal: (input: {
    sessionId: string
    commandId?: string
  }) => Promise<GoalResult>
  /**
   * Resumes a paused goal, which starts work again. Refused as
   * `pauseGoal()`.
   */
  resumeGoal: (input: {
    sessionId: string
    commandId?: string
  }) => Promise<GoalResult>
  /**
   * Clears the session's goal. Where the harness takes it as a typed
   * command it is a turn of its own and is refused while a turn runs (stop
   * the turn, then clear); elsewhere it is taken at any time and a running
   * turn finishes. Otherwise as `setGoal()`.
   */
  clearGoal: (input: {
    sessionId: string
    commandId?: string
  }) => Promise<GoalResult>
  /**
   * Restarts the agent of a session whose `failure` offers `restart-agent`
   * (an agent on another Keeper protocol, for one): the old Keeper is
   * stopped and a fresh harness resumes the same vendor conversation. It
   * sends no message and requires a saved resume target. A session without a
   * failure returns success immediately. Concurrent calls share one restart.
   * Hyper never calls this itself.
   */
  restartAgent: (
    input: { sessionId: string } & StopWait
  ) => Promise<{ restarted: true }>
  /**
   * Answers one open approval. A repeat of the same `commandId` with the
   * same approval and choice returns once the first answer has closed it.
   * It resolves when the request closes, with no deadline or timer; if the
   * vendor never reports a sent answer's result, Stop, turn end, or process
   * loss closes it as `unknown`. `note` is text for the model: it goes, as
   * given, into the harness's own field for it, and only with a choice that
   * `takesNote`; otherwise it is refused with `invalid-request`. `content`
   * is what the person filled in: it goes, as given and unchecked, with a
   * choice that has a `contentSchema`, and is refused the same way with any
   * other.
   */
  answerApproval: (
    input: {
      sessionId: string
      approvalId: string
      commandId?: string
    } & (
      | {
          choiceId: string
          note?: string
          content?: JsonObject
          response?: never
        }
      | {
          response: JsonValue
          choiceId?: never
          note?: never
          content?: never
        }
    )
  ) => Promise<{ outcome: ApprovalResolved['outcome'] }>
  /**
   * Answers one open ask, every question in one go, keyed by question id.
   * Refused with `invalid-request` when an answer does not fit the ask, and
   * with `unsupported-by-provider` (capability `questions`) only when the
   * provider declares no questions. A repeat of the same `commandId` with
   * the same input returns the first result and never sends twice.
   */
  answerQuestion: (input: AnswerQuestionInput) => Promise<AnswerResult>
  /**
   * Declines one open ask: no answer is coming. The provider sends its
   * harness's own refusal, or closes the ask itself when the harness is
   * answered by a message. Resolves with `declined` once the ask has closed,
   * so a message sent next is a message. The same one-per-ask rule and
   * replay by `commandId` as `answerQuestion()`.
   */
  declineQuestion: (input: DeclineQuestionInput) => Promise<AnswerResult>
  /**
   * Asks the harness to compact its own context, in place, with its own
   * summary. Resolves when the compaction has ended, with its outcome. No
   * message is recorded. Refused with `unsupported-by-provider` (capability
   * `compaction`) when the provider can't ask for it or can't take
   * `instructions`, and with `invalid-request` (refusal `turn-running`)
   * where `support.compaction.whileTurnRuns` is `refused` and a turn runs.
   * Where it is `joins`, a request during a turn compacts inside that turn
   * and resolves when the compaction ends, with that turn's id.
   * A repeat of the same `commandId` returns the first result.
   */
  compact: (input: CompactInput) => Promise<CompactResult>
  /** The session's current state. Reads no history. */
  getSession: (input: { sessionId: string }) => Promise<
    | (UnreadableSession & { lastTurn?: never })
    | (SessionView & {
        /** The session's history version now (see readTurns). */
        historyVersion?: HistoryVersion
        /** Where the active conversation begins. Absent through an endpoint whose server predates it. */
        activeFrom?: ActiveFrom
        lastSeq?: number | null
        epoch?: string
        lastEntryId: string | null
        lastTurn: Extract<PublicEntry, { type: 'turn.completed' }> | null
      })
  >
  /** Every session in the data folder. Reads no history. */
  listSessions: () => Promise<readonly SessionListEntry[]>
  /**
   * The versions this folder's sessions and running agents use. Compare with
   * a new release's `takeoverCompatibility()` before you update.
   */
  versionsInUse: () => Promise<HyperVersions>
  /**
   * Plays the session's log as it stood when the read began, in order.
   * `types` keeps only those entry types. The result is the full read
   * filtered to that list: same snapshot, order, ids, and anchors.
   */
  read: (
    input: {
      sessionId: string
      raw?: boolean
    } & (
      | {
          after?: string | ConversationCursor | null
          before?: string
          messages?: number
          entries?: never
          maxDecodeBytes?: never
          types?: readonly PublicEntry['type'][]
        }
      | {
          entries: number
          after: ConversationCursor
          maxDecodeBytes?: never
          before?: never
          messages?: never
          types?: readonly PublicEntry['type'][]
        }
      | {
          entries: number
          before?: ConversationCursor
          /** Optional byte budget for reconstructing this typed entry window. */
          maxDecodeBytes?: number
          types: readonly [PublicEntry['type'], ...PublicEntry['type'][]]
          messages?: never
          after?: never
        }
    ),
    onEntry: (entry: PublicEntry) => void | Promise<void>
  ) => Promise<
    {
      older: boolean
      newer: boolean
      /** Typed entry pages are delivered only when their coverage is ready. */
      ready?: boolean
      /** The history version taken when the read began (see readTurns). */
      historyVersion?: HistoryVersion
      /** Where the active conversation begins. Absent through an endpoint whose server predates it. */
      activeFrom?: ActiveFrom
    } & Partial<SequencePosition>
  >
  /**
   * Delivers a session's entries after `after`, then new ones as they
   * happen. Returns a function that ends the subscription. An entry is
   * delivered once the listener has finished with the one before.
   */
  subscribe: (
    input: SubscribeInput,
    listener: (entry: PublicEntry) => void | Promise<void>
  ) => Promise<SubscriptionStop>
  /** Stops every agent. The manager stays open. */
  stopEverything: (options?: StopWait) => Promise<void>
  /** The data folder this manager holds. */
  readonly dataDirectory: string
  /** Stops every agent and releases the data folder. */
  close: (options?: StopWait) => Promise<void>
  /**
   * Releases the data folder and leaves the agents running. Open the folder
   * again to take them back.
   */
  detach: () => Promise<void>
}
