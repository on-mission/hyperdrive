/**
 * Everything exported from `@on-mission/hyperdrive`.
 *
 * @module hyperdrive
 */

import compat from '../compat.json' with { type: 'json' }

/** The Keeper protocol version of this release. */
export const releaseCompat: {
  readonly keeper: number
} = compat

export type { AskInput, AskResult } from './conversation/ask.js'
export {
  formatHandoff,
  type HandoffLimits
} from './conversation/format-handoff.js'
export type {
  HandoffBuilt,
  HandoffMode,
  HandoffResult,
  SwitchPlan,
  SwitchResult,
  SwitchSessionInput
} from './conversation/handoff.js'
export type { ConversationItem } from './conversation/items.js'
export type { RestoreInput } from './conversation/restore.js'
export type {
  CompactionSlice,
  CompactionTurnItem,
  SummarizeInput,
  SummarizeRangeInput,
  SummarizeRangeResult,
  SummarizerHook
} from './conversation/summarize.js'
export type { ConversationTurn } from './conversation/turn-index.js'
export type {
  ConversationPart,
  ReadTurnsInput,
  TurnPart
} from './conversation/turns.js'
export {
  connectSessionManager,
  type ServedSessionManager
} from './endpoint/client.js'
export { serveSessionManager } from './endpoint/server.js'
export type {
  CommandEntry,
  CommandList,
  ListCommandsInput
} from './events/commands.js'
export type { ImageInput } from './events/outgoing-text.js'
export type { PlanKind } from './events/plan-id.js'
export type {
  AccountLimits,
  AccountLimitWindow,
  AnswerResult,
  ApprovalChoice,
  ApprovalRequested,
  ApprovalResolved,
  ApprovalSubject,
  AskedQuestion,
  CompactInput,
  CompactResult,
  ContinueTurnResult,
  FailureKind,
  Goal,
  GoalResult,
  HeldWork,
  HeldWorkKind,
  ImageRef,
  MessageRole,
  PublicEntry as SharedEntry,
  QuestionAnswer,
  QuestionAnswers,
  QuestionAsked,
  QuestionOption,
  ReleaseQueueResult,
  RestoreResult,
  SendRoute,
  StopResult,
  SummarizeResult,
  ToolPage,
  TurnCause,
  TurnFailure,
  TurnOutcome
} from './events/schema.js'
export type {
  AnswerQuestionInput,
  DeclineQuestionInput,
  SendInput
} from './events/send-input.js'
export type {
  ActiveFrom,
  ConversationCursor,
  SequencePosition,
  SubscriptionStop
} from './events/sequence.js'
export type {
  ChangeSelectionInput,
  DeleteSessionInput,
  ForkSessionInput,
  ForkSessionResult,
  HarnessOptions,
  McpServer,
  SessionListEntry,
  SessionView,
  StartSessionInput,
  SubscriberDrop,
  UnreadableSession,
  VendorTools
} from './events/session-types.js'
export type {
  CallToolInput,
  ReadResourceInput,
  ResourceContent,
  ResourceRead,
  ToolCallResult
} from './events/tool-ui.js'
export type { TurnRef } from './events/turn-id.js'
export { TurnId } from './events/turn-id.js'
export type {
  HistoryVersion,
  JsonValue
} from './events/values.js'
export type { FailureCapability, FailureData, HyperRefusal } from './failure.js'
export { describeFailure, HyperFailure } from './failure.js'
export type { LeftAtOpen } from './host/left-at-open.js'
export {
  type StoreMigrationProgress,
  storesToMigrate
} from './host/store-migrations/stores.js'
export {
  createSessionManager,
  type Diagnostic,
  type SessionManager,
  type SessionManagerOptions
} from './manager/index.js'
export type {
  SetHostToolsInput,
  SetHostToolsResult
} from './manager/tool-selection.js'
export type {
  HostTool,
  HostToolCall,
  HostToolCaller,
  HostToolCallOf,
  HostToolMessages,
  HostToolResult,
  HostTools
} from './manager/tools.js'
export type { StopWait, SubscribeInput } from './manager/types.js'
export type {
  ListedWork,
  ListWorkResult,
  WorkOutputResult,
  WorkReply
} from './manager/work.js'
export { defaultDataDirectory, isSupportedPlatform } from './platform/index.js'
export { antigravity } from './providers/antigravity/index.js'
export type {
  Apply,
  BooleanOption,
  Catalogue,
  CatalogueModel,
  Choice,
  Option,
  ResolvedSelection,
  Role,
  Scope,
  Selection,
  SelectOption,
  Unset,
  When
} from './providers/catalogue.js'
export { claude } from './providers/claude/index.js'
export { codex } from './providers/codex/index.js'
export type { Provider } from './providers/contract.js'
export { cursor } from './providers/cursor/index.js'
export { grok } from './providers/grok-cli/index.js'
export type {
  ContinueTurnSupport,
  GoalSupport,
  HandoffSupport,
  ProviderOptions,
  ProviderSupport,
  ProviderUpdate,
  QuestionSupport,
  SignIn,
  SignInOutcome
} from './providers/index.js'
export { ProviderStatus } from './providers/options.js'
export type {
  InstallEvent,
  InstallResult,
  InstallRun,
  InstallStart,
  ResolvedProviderSetup,
  SignInRequest
} from './providers/setup.js'
export type { UsageHistory } from './usage/history.js'
export { type HyperVersions, takeoverCompatibility } from './versions.js'
