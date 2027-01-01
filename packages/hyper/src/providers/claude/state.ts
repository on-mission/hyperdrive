import type { AccountLimitWindow } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'
import type {
  ConnectionId,
  MessageAnchor,
  RequestId
} from '../../keeper/record.js'
import type { ClaudeAssistantEvidence, LimitEvidence } from './failure.js'
import type { ClaudeMcpTool } from './mcp-tools.js'
import type { PermissionUpdate } from './sdk-types.js'

export const stdio = 'stdio#0' as ConnectionId

type Pending = {
  id: string
  name: string
  toolInput?: Record<string, unknown>
  toolUseID?: string
  suggestions?: PermissionUpdate[]
  turnId?: string | null
  /** An ask's question texts; a question's id is its position. */
  questions?: string[]
  /** Our answer to the ask was written. */
  answered?: true
}

export type Settings = Record<string, JsonValue>

type Steer = {
  accepted: boolean
  started?: boolean
  stopped?: boolean
  stopIds?: string[]
  missed?: boolean
  noticed?: boolean
}

export type HeldTool = {
  callbackId: string
  request: RequestId
  tool: string
  callId: string
  hasCorrelation: boolean
  available?: boolean
  toolId?: string
  input: JsonValue
  turnId: string | null
}

/**
 * The held work Claude has reported, as Hyper last wrote it: background
 * tasks by task id (with the run id Claude gave, to name a task's wake),
 * crons and wakeups by id, and the ids a cancel (CronDelete or
 * ScheduleWakeup stop) ended.
 */
export type ClaudeWork = {
  tasks: Record<string, { work: JsonValue; runId?: string; reported?: true }>
  schedules: Record<string, JsonValue>
  cancelled: Record<string, true>
  /** Task ids by the run id Claude gave them, to name a task's wake after it ended. */
  runs?: Record<string, string>
  /** Tasks that ended, so a list Claude sends a moment later can't bring one back. */
  ended?: Record<string, true>
}

export type Body = {
  hostServerName?: string
  pendingHostChanges?: Record<string, HostToolSelection>
  session: string | null
  settings: Settings
  tools: Tool[]
  turnMessages?: Record<string, string>
  steers?: Record<string, Steer>
  helpers?: Record<
    string,
    { taskId: string | null; name: string | null; background?: boolean }
  >
  toolNames?: Record<string, string>
  toolAvailability?: Record<string, boolean>
  toolIds?: Record<string, string>
  attribution?: Record<string, string | null>
  queuedPrompts?: Record<string, true>
  promptStarts?: Record<string, boolean>
  lastClosedTurn?: string | null
  wakePending?: boolean
  wakeModel?: string | null
  vendorPrompt?: string
  vendorPromptTurn?: string
  ready?: boolean
  /** This worker answers `supportedCommands`. Absent: it was started before it could. */
  listsCommands?: true
  /** This worker answers `mcpReadResource` and `mcpCall`. Absent: it was started before it could. */
  readsMcp?: true
  /** This worker answers `stopTask` and `getTaskOutput`. Absent: started before it could. */
  controlsTasks?: true
  work?: ClaudeWork
  resumeTarget?: string | null
  resumeConfirmed?: boolean
  resumeMissing?: boolean
  controls?: State['controls']
  selectionErrors?: Record<string, JsonValue>
  compaction?: string | null
  compactionSummary?: string | null
  compactCommands?: Record<string, true>
  recentTurns?: string[]
  recentMessages?: State['recentMessages']
  limits?: JsonValue[]
  reportedErrorResult?: boolean
  reportedMcp?: Record<string, true>
}

type Tool = {
  id?: string
  name: string
  description: string
  inputSchema: JsonValue
  schemaVersion: number
}

type HostToolSelection = { name?: string; hash: string; tools: Tool[] }

export type State = {
  hostServerName: string
  /** A new session's first prompt has no earlier work emitting output. */
  safeInitialPrompt: string | null | undefined
  pendingHostChanges: Record<string, HostToolSelection>
  bytes: number[]
  anchor: MessageAnchor | null
  outBytes: number[]
  outAnchor: MessageAnchor | null
  settings: Settings
  tools: Tool[]
  session: string | null
  resume: string | null
  resumeConfirmed: boolean
  resumeMissing: boolean
  reportedMcp: Record<string, true>
  turn: string | null
  ready: boolean
  /** The worker said at start that it answers `supportedCommands`. */
  listsCommands: boolean
  /** The worker said at start that it answers `mcpReadResource` and `mcpCall`. */
  readsMcp: boolean
  /** The MCP tool behind each call the worker looked up, until its result. */
  mcpTools: Record<string, ClaudeMcpTool>
  controlsTasks: boolean
  work: ClaudeWork
  /** The cause the current vendor turn was given at its start, if any. */
  turnCause: boolean
  /** Tool calls held work is made from, by tool use id, from the assistant's frames. */
  workCalls: Record<string, { name: string; input: Record<string, unknown> }>
  pending: Record<string, Pending>
  requests: Record<string, RequestId>
  items: Record<string, string>
  unfinishedText: Record<string, { text: string; helper: string | null }>
  attribution: Record<string, string | null>
  interrupted: boolean
  blocks: Record<
    string,
    { index: number; type: string; claimed: boolean; item: string }[]
  >
  blockCounts: Record<string, number>
  reasoningStarted: Record<string, true>
  sessionId: string
  toolNames: Record<string, string>
  toolAvailability: Record<string, boolean>
  toolIds: Record<string, string>
  activeTools: Record<
    string,
    { name: string; input: JsonValue; helper: string | null }
  >
  closedTools: Record<string, true>
  turnMessages: Record<string, string>
  lastAssistant: string | null
  usageModel: string | null
  assistantEvidence: ClaudeAssistantEvidence | null
  generation: string | null
  controls: Record<
    string,
    { method: string; value: JsonValue; selection?: JsonValue }
  >
  selectionErrors: Record<string, JsonValue>
  steers: Record<string, Steer>
  helpers: Record<
    string,
    { taskId: string | null; name: string | null; background?: boolean }
  >
  interruptReason: 'stop' | null
  cut: string | null
  legacyCut?: string
  heldTools: Record<string, HeldTool>
  queuedPrompts: Record<string, true>
  promptStarts: Record<string, boolean>
  lastClosedTurn: string | null
  wakePending: boolean
  wakeModel: string | null
  /** The prompt of a turn Claude starts by itself, held until that turn opens. */
  vendorPrompt: string | null
  /** A turn Claude opened by its start frame, before its prompt hook reported the prompt. */
  vendorPromptTurn: string | null
  compaction: string | null
  /** The summary the PostCompact hook gave for the open attempt. */
  compactionSummary: string | null
  /** Commands that asked for a compaction (`compact()`), by command id. */
  compactCommands: Record<string, true>
  /** The newest turns begun, oldest first. */
  recentTurns: string[]
  /** The newest messages of the conversation itself, each with its turn. */
  recentMessages: [uuid: string, turn: string][]
  limits: AccountLimitWindow[]
  /** What the last `rate_limit_event` said blocks this turn, if anything. */
  lastLimit: LimitEvidence | null
  reportedErrorResult: boolean
}

export const bytes = (value: unknown) =>
  Buffer.from(`${JSON.stringify(value)}\n`)

export const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}

/** The name Claude gives an MCP server in its tool names. */
export const claudeServerName = (server: string): string => {
  const name = server.replace(/[^a-zA-Z0-9_-]/g, '_')
  return server.startsWith('claude.ai ')
    ? name.replace(/_+/g, '_').replace(/^_|_$/g, '')
    : name
}

/** Claude normalizes the server and tool parts before qualifying an MCP tool. */
export const qualifiedHostTool = (server: string, tool: string): string =>
  `mcp__${claudeServerName(server)}__${tool.replace(/[^a-zA-Z0-9_-]/g, '_')}`

/** The configured MCP server that Claude would name the same as the host's. */
export const clashingServer = (
  servers: Record<string, unknown>,
  host: string
): string | undefined =>
  Object.keys(servers).find(
    name => claudeServerName(name) === claudeServerName(host)
  )

/** Why host tools named `host` can't sit beside the configured `server`. */
export const hostNameConflict = (host: string, server: string): string =>
  host === server
    ? `Claude's host tools use the MCP server name '${host}', which is already configured.`
    : `Claude's host tools use the MCP server name '${host}', which Claude names the same as the configured server '${server}'.`
