import type { AskEvent } from '../../events/question-answers.js'
import type {
  Citation,
  McpServerStatus,
  QuestionAnswers,
  TurnCause
} from '../../events/schema.js'
import type { DeclaredToolSet, JsonValue } from '../../events/values.js'
import type { ConnectionId, MessageAnchor } from '../../keeper/record.js'
import type { Settings } from '../catalogue.js'
import type { BeforeResume } from '../contract.js'
import type { ToolSocket, ToolSocketState } from '../tool-socket.js'
import { codexApplied } from './catalogue.js'
import type { CodexTurnError } from './notifications.js'
import type { AgentLabel } from './unified.js'
import type { AccountRateLimits, CountedUsage, HeldLimits } from './usage.js'

export const stdio = 'stdio#0' as ConnectionId

/** The id of the failed turn recorded for a prompt Codex rejected. */
export const rejectedTurnPrefix = 'rejected-'

export type Pending = {
  id: string | number
  turn: string
  thread: string
  method: string
  choices?: Record<string, JsonValue>
  /** An async question: its ask, answered by the next prompt. */
  asyncQuestion?: AskEvent
}

type TextMetadata = AgentLabel & {
  delivery?: 'async'
  citations?: Citation[]
}

export type TextItem = {
  helperId?: string
  turnId: string
  kind: 'text' | 'reasoning'
  text: string
  completed: boolean
  sawSummary?: boolean
  sawContent?: boolean
  summaryText?: string
  contentText?: string
  metadata?: TextMetadata
}

export type State = {
  sessionId: string
  plans: Record<string, string>
  planIds: { prose?: string; steps?: string }
  bytes: number[]
  outBytes: number[]
  outAnchor: MessageAnchor | null
  rpc: Record<string, string>
  socket: ToolSocketState
  socketItems: Set<string>
  liveTools: boolean
  /**
   * The person's own `model_reasoning_summary`, as Codex reported it when the
   * agent started. Null when unset, not yet read, or the read failed.
   */
  personSummary: string | null
  /**
   * Whether the `initialize` in this agent's record carries Hyper's mark for
   * reading the person's config. A record written by an older Hyper has no
   * mark, and its running agent is never asked.
   */
  readsPersonConfig: boolean
  hostChange: {
    id: string
    tools: DeclaredToolSet
    previous: DeclaredToolSet
    waiting: Record<string, string>
  } | null
  declaredTools: DeclaredToolSet
  socketServer: ReturnType<typeof ToolSocket.server>
  rpcFrames: Record<string, Frame>
  retriedPrompts: Set<string>
  recovery: Recovery | null
  promptTurns: Record<string, string>
  pendingPromptReplies: Set<string>
  /**
   * Background terminals: commands still running when their turn ended,
   * by Codex's processId, with the item Codex started them with.
   */
  heldTasks: Record<string, HeldTask>
  /** Codex's thread queue as last listed, by queued item id. */
  heldQueue: Record<string, HeldQueued>
  /**
   * Queued items gone from Codex's list while a turn runs, not yet known to
   * have started a turn (its user message names them) or not.
   */
  queueRemovals: string[]
  /** Work ids Codex said it ended for Hyper: terminals terminated, queue items deleted. */
  cancelledWork: string[]
  /** Cancel requests written and not yet answered: request id → work id. */
  cancelAsked: Record<string, string>
  /** Held-work requests written and waiting for Codex's answers, by command id. */
  workRequests: Record<string, Record<string, JsonValue | null>>
  /** Codex's goal, when it last said, is active. */
  goalActive: boolean
  /** Why Codex started a turn, learnt only after it began (a queued item). */
  turnCauses: Record<string, TurnCause>
  /** A continue whose turn has not started: its command, and the turn it carries on. */
  continuing: { commandId: string; turnId: string } | null
  unattributedTurns: Set<string>
  /** The running main-thread turn, when Codex started it without a prompt from us. */
  vendorTurn: string | null
  steers: Record<
    string,
    { accepted: boolean; stopped: boolean; turnId: string | null }
  >
  anchor: MessageAnchor | null
  thread: string | null
  turn: string | null
  helpers: string[]
  helperThreads: Record<string, string>
  openHelpers: string[]
  usage: Record<string, CountedUsage>
  heldUsage: Array<{ thread: string; usage: JsonValue; anchor: MessageAnchor }>
  helperTotals: Record<string, number[]>
  helperParents: Record<string, string>
  heldHelperRequests: Array<{
    anchor: MessageAnchor
    value: JsonValue
    replayFrom: { seq: number; byteOffset: number }
  }>
  awaitingHelpers: Record<string, string[]>
  previousTurn: string | null
  terminalError: CodexTurnError | null
  interruptReason: 'stop' | null
  stoppedTurns: Set<string>
  endedToolIds: Set<string>
  mcpFailures: Set<string>
  mcpServers: Map<string, McpServerStatus>
  interruptedTurns: Set<string>
  terminalRequests: Record<
    string,
    { turnId: string; itemId: string; processId: string }
  >
  interruptRequests: Record<string, string>
  compactionAttempt: string | null
  /** The open compaction's turn, as its contextCompaction item names it. */
  compactionTurn: string | null
  /**
   * Codex's own count of the context after the open compaction: the
   * `last.totalTokens` it recomputes and sends on the compaction turn.
   */
  compactionTokensAfter: number | null
  /** A compaction asked for with `compact()`, and its turn once Codex started it. */
  compact: { commandId: string; turnId: string | null } | null
  /**
   * A goal pause or clear the agent was started with: sent after
   * `initialize` and before the thread resumes; the resume waits for its
   * answer (`thread` holds the live-tools choice for that start).
   */
  beforeResume: {
    commandId: string
    command: BeforeResume['command']
    sent: boolean
    thread: boolean | null
  } | null
  limits: HeldLimits | null
  limitsReady: boolean
  limitsPending: Array<{ body: AccountRateLimits; seq: number; at: number }>
  limitsSentSeq: number | null
  pending: Record<string, Pending>
  asyncAnswers: Record<
    string,
    { request: string; text: string; answers?: QuestionAnswers }
  >
  asyncSeen: string[]
  settings: Record<string, unknown>
  startup: 'new' | 'resume' | 'continue' | 'fork'
  forkSource: string | null
  forkEphemeral: boolean
  forkTurn: string | null
  resume: string | null
  filePaths: Record<string, string[] | null>
  textItems: Map<string, TextItem>
  agentItems: Record<string, TextMetadata>
  toolItems: Record<
    string,
    {
      output: string
      started: boolean
      turnId: string
      digest?: string
      durationMs?: number
      nativeActivity?: true
      processId?: string
      command?: boolean
      stopFailed?: boolean
      /** The commandExecution item Codex started it with. */
      item?: JsonValue
    }
  >
  tools: readonly {
    name: string
    description: string
    inputSchema: JsonValue
  }[]
}

export type HeldTask = { itemId: string; turnId: string; item: JsonValue }
export type HeldQueued = { clientId: string; text: string; position: number }

export type Body = {
  thread: string | null
  settings: Record<string, JsonValue>
  heldTasks?: Record<string, HeldTask>
  heldQueue?: Record<string, HeldQueued>
  goalActive?: boolean
  toolItems?: State['toolItems']
  stoppedTurns?: string[]
  stoppedSteers?: Record<string, string>
  endedToolIds?: string[]
  mcpFailures?: string[]
  mcpServers?: McpServerStatus[]
  interruptedTurns?: string[]
  terminalRequests?: State['terminalRequests']
  interruptRequests?: State['interruptRequests']
  socket?: ToolSocketState
  socketItems?: string[]
  liveTools?: boolean
  personSummary?: string
  planIds?: { prose?: string; steps?: string }
  previousTurn?: string
  textItems?: [string, TextItem][]
  promptTurns?: Record<string, string>
  pendingPromptReplies?: string[]
  unattributedTurns?: string[]
  previousUsage?: JsonValue
  previousUsages?: Record<string, JsonValue>
  helperTotals?: Record<string, number[]>
  helperParents?: Record<string, string>
  heldHelperRequests?: JsonValue
  awaitingHelpers?: Record<string, string[]>
  limitsSnapshot?: JsonValue
  limitsState?: JsonValue
  asyncPending?: Record<
    string,
    {
      id: string
      turn: string
      thread: string
      question: NonNullable<Pending['asyncQuestion']>
    }
  >
  /** Saved answers are JSON under consumer TypeScript settings as well. */
  asyncAnswers?: State['asyncAnswers'] & Record<string, JsonValue>
  asyncSeen?: string[]
}

export type SavedUsage = Omit<
  CountedUsage,
  'seenTotals' | 'childSeen' | 'reportedIdentity'
> & {
  seenTotals: number[]
  childSeen: [string, number[]][]
  reportedIdentity: Array<
    CountedUsage['reportedIdentity'] extends ReadonlySet<infer T> ? T : never
  >
}

export type Frame = {
  id?: string | number
  method?: string
  params?: Record<string, any>
  result?: Record<string, any>
  error?: unknown
}

type Recovery = {
  commandId: string | null
  prompt: Frame | null
  resume: Frame
  stage: 'unarchive' | 'resume'
  unarchived: boolean
}

export const bytes = (value: unknown) =>
  Buffer.from(`${JSON.stringify(value)}\n`)

export function resolvedSettings(
  input: Record<string, unknown>,
  hadPermission = false
): Record<string, unknown> {
  const source = input['settings']
  const result = Object.fromEntries(
    Object.entries(input).filter(([key]) => key !== 'env')
  )
  if (source === undefined) return result
  if (source === null || typeof source !== 'object' || Array.isArray(source))
    throw new Error('Invalid Codex catalogue settings.')
  const applied = codexApplied(source as Settings)
  const {
    sandbox: _sandbox,
    approvalPolicy: _approval,
    effort: _effort,
    serviceTier: _speed,
    interaction: _interaction,
    ...rest
  } = result
  const keepAccess =
    !Object.hasOwn(source, 'permission') &&
    !hadPermission &&
    (_sandbox !== undefined || _approval !== undefined)
  return {
    ...rest,
    ...(keepAccess
      ? {
          ...(_approval === undefined ? {} : { approvalPolicy: _approval }),
          ...(_sandbox === undefined ? {} : { sandbox: _sandbox })
        }
      : {
          approvalPolicy: applied.permission.approvalPolicy,
          ...(applied.permission.sandbox === undefined
            ? {}
            : { sandbox: applied.permission.sandbox })
        }),
    ...((source as Settings)['interaction'] !== undefined
      ? { interaction: (source as Settings)['interaction'] }
      : {}),
    ...(applied.effort === undefined ? {} : { effort: applied.effort }),
    ...(applied.serviceTier === undefined
      ? {}
      : { serviceTier: applied.serviceTier })
  }
}
