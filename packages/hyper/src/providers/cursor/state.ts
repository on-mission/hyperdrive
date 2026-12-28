import type { JsonValue } from '../../events/values.js'
import type {
  ConnectionId,
  MessageAnchor,
  RequestId
} from '../../keeper/record.js'
import type { ToolSocketState } from '../tool-socket.js'
import type { ItemState } from './events.js'

export const stdio = 'stdio#0' as ConnectionId

type Tool = {
  id?: string
  name: string
  description: string
  inputSchema: JsonValue
  schemaVersion: number
  permission?: 'allow' | 'harness'
}

export type Settings = Record<string, JsonValue>

export type Body = {
  agentId: string | null
  settings: Settings
  tools: Tool[]
  currentTools?: Tool[]
  nextTools?: Tool[]
  modelId: string
  /** Appended instruction not yet prepended to an outgoing prompt. */
  context: string | null
  /** Hyper's MCP server for 'harness' host tools, kept for a takeover. */
  socket?: ToolSocketState
}

export type State = {
  bytes: number[]
  anchor: MessageAnchor | null
  outBytes: number[]
  outAnchor: MessageAnchor | null
  settings: Settings
  tools: Tool[]
  nextTools: Tool[] | null
  agentId: string | null
  resume: string | null
  turn: string | null
  /** A continue the SDK has not accepted or refused yet: its command, and the turn it carries on. */
  continuing: { commandId: string; turnId: string } | null
  /**
   * A summarize the SDK has not accepted or refused yet, by its command,
   * set by the command's note. Like `continuing` it is never saved: the
   * note is in the record after the last saved body, so a rebuilt fold
   * reads it again.
   */
  summarizing: string | null
  modelId: string
  steers: Record<string, true | string>
  items: ItemState
  hostNames: Set<string>
  tasks: Set<string>
  helpers: Map<string, string>
  helperCalls: Map<string, string>
  pending: Record<RequestId, { turnId: string | null }>
  requests: Record<RequestId, string>
  callbackNames: Record<RequestId, string>
  opened: boolean
  /** Hyper has emitted vendor-session for this incarnation. */
  reportedVendorSession: boolean
  context: string | null
  interruptReason: 'stop' | null
  sessionId: string
  /** Tool calls started this turn that have not yet received tool.completed. */
  activeTools: Record<string, { helperId: string | null }>
  /** Tool calls that already have a terminal tool.completed for this turn. */
  finishedTools: Set<string>
  /** Tool calls whose tool.started this turn has emitted. */
  startedTools: Set<string>
  /**
   * Hyper's MCP server for 'harness' host tools: the consumer's server name
   * and the key the SDK names it by. Null when the agent has no socket.
   */
  host: { name: string | undefined; server: string } | null
  socket: ToolSocketState
  /**
   * The run under way: the turn that sent it, how many turns Cursor started
   * in it by itself, and whether a Cursor turn has just ended in it, the
   * point where Cursor can start a turn of its own (a goal continuation).
   */
  run: { turn: string; vendorTurns: number; turnEnded: boolean } | null
  /** Steers sent and not yet settled, by command, with their text. */
  steerTexts: Record<string, string>
}

export const bytes = (value: unknown) =>
  Buffer.from(`${JSON.stringify(value)}\n`)

export const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
