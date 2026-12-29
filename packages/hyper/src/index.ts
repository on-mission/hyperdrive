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

export {
  formatHandoff,
  type HandoffLimits
} from './conversation/format-handoff.js'
export type {
  HandoffBuilt,
  HandoffMode,
  HandoffResult,
  SwitchPlan,
  SwitchResult
} from './conversation/handoff.js'
export { Handoff } from './conversation/handoff.js'
export type { ConversationItem } from './conversation/items.js'
export type { RestoreInput } from './conversation/restore.js'
export type {
  CompactionPrompt,
  CompactionSlice,
  CompactionTurnItem,
  SummarizeInput,
  SummarizeRangeInput,
  SummarizeRangeResult,
  SummarizerHook
} from './conversation/summarize.js'
export { TurnIndex } from './conversation/turn-index.js'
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
export { createId } from './events/id.js'
export type { ParsedPlanId, PlanKind } from './events/plan-id.js'
export { PlanId, planKinds } from './events/plan-id.js'
export type { Projection, StoredPlan } from './events/project.js'
export { applyProjection, emptyProjection } from './events/project.js'
export type {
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
  GoalAction,
  GoalResult,
  HeldWork,
  HeldWorkKind,
  QuestionAnswer,
  QuestionAnswers,
  QuestionAsked,
  QuestionOption,
  ReleaseQueueResult,
  RestoreResult,
  SharedEntry,
  SummarizeResult,
  ToolPage,
  TurnCause,
  TurnOutcome
} from './events/schema.js'
export {
  approvalCancelChoiceId,
  hasUnreadableApprovalCommand,
  hasUnreadableApprovalText,
  TurnFailure,
  toolSubjectMaxLength
} from './events/schema.js'
export type {
  AnswerQuestionInput,
  DeclineQuestionInput,
  SendInput
} from './events/send-input.js'
export type {
  ConversationCursor,
  SequencePosition,
  SubscriptionStop
} from './events/sequence.js'
export type {
  HarnessOptions,
  McpServer,
  SessionListEntry,
  VendorTools
} from './events/session-types.js'
export { mcpServerSchema } from './events/session-types.js'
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
  DeclaredToolSet,
  Failure,
  HistoryVersion,
  JsonValue,
  SessionEventInput,
  SessionId,
  SessionSettings
} from './events/values.js'
export type { FailureCapability, FailureData, HyperRefusal } from './failure.js'
export { describeFailure, HyperFailure } from './failure.js'
export type { LeftAtOpen } from './host/left-at-open.js'
export { sessionStoreVersion } from './host/session-store.js'
export {
  type StoreMigrationProgress,
  storesToMigrate
} from './host/store-migrations/stores.js'
export type { LaunchSpec } from './keeper/port.js'
export type {
  ChannelId,
  ConnectionId,
  Incarnation,
  MessageAnchor,
  RecordEntry,
  RequestId,
  SourceKey
} from './keeper/record.js'
export { requestId, sourceKey } from './keeper/record.js'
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
  HostToolCutoff,
  HostToolMessages,
  HostToolResult,
  HostTools
} from './manager/tools.js'
export { defaultHostToolMessages } from './manager/tools.js'
export type { StopWait } from './manager/types.js'
export type { HostOperatingSystem } from './platform/index.js'
export {
  defaultDataDirectory,
  hostOperatingSystem,
  hostValue,
  isSupportedPlatform
} from './platform/index.js'
export type {
  Apply,
  BooleanOption,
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
export { Catalogue, catalogueSchema } from './providers/catalogue.js'
export type {
  AnyProvider,
  BeforeResume,
  Command,
  Driver,
  EncodedAction,
  EndRunningWork,
  Fold,
  FoldContext,
  FoldOutput,
  ForkPoint,
  OpenRequest,
  PromptBatch,
  PromptMessage,
  Provider,
  ProviderAgent,
  ProviderCommands,
  ProviderSetup as AgentSetup,
  QueuedPromptFormat,
  RequestOrigin,
  ResumeHandle,
  SettingsResult,
  StartInput,
  StrictProvider,
  TurnEndCodec
} from './providers/contract.js'
export type {
  AccountEvidence,
  ContinueTurnSupport,
  GoalSupport,
  ProviderAccount,
  ProviderModels,
  ProviderSupport,
  ProviderUpdate,
  QuestionSupport,
  SignIn,
  UpdateEvidence
} from './providers/index.js'
export type {
  InstallEvent,
  InstallResult,
  InstallStart,
  ProviderSetup,
  ResolvedProviderSetup
} from './providers/setup.js'
export type { UsageHistory } from './usage/history.js'
export { windowUsedPercent } from './usage/limits.js'
export type {
  UsageCostSums,
  UsageSummary,
  UsageSummaryGroup
} from './usage/summary.js'
export { summarizeUsage } from './usage/summary.js'

import type { ConnectionId } from './keeper/record.js'

/** The connection carrying a harness's standard input and output. */
export const stdio = 'stdio#0' as ConnectionId

export { type ImageInput, imageInputSchema } from './events/outgoing-text.js'
export {
  type AskEvent,
  answerParts,
  type QuestionReply
} from './events/question-answers.js'
export {
  type DecoderState,
  decodeJsonLines,
  type JsonLine
} from './keeper/json-lines.js'
export { readProviderLimits } from './manager/provider-services.js'
export type {
  ListedWork,
  ListWorkResult,
  WorkOutputResult,
  WorkReply
} from './manager/work.js'
export { antigravity } from './providers/antigravity/index.js'
export { claude } from './providers/claude/index.js'
export { codex } from './providers/codex/index.js'
export { cursor } from './providers/cursor/index.js'
export { grok } from './providers/grok-cli/index.js'
export { imageMediaType } from './providers/image.js'
export type { ProviderOptions } from './providers/index.js'
export { ProviderStatus } from './providers/options.js'
export { checkForUpdate, readProviderStatus } from './providers/read-account.js'
export { ToolSocket, type ToolSocketState } from './providers/tool-socket.js'
export { type HyperVersions, takeoverCompatibility } from './versions.js'
