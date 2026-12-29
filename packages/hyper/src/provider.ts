/**
 * Everything exported from `@on-mission/hyperdrive/provider`: what a provider
 * author builds with. An app that uses Hyper needs only
 * `@on-mission/hyperdrive`.
 *
 * @module hyperdrive-provider
 */

import type { ConnectionId } from './keeper/record.js'

/** The connection carrying a harness's standard input and output. */
export const stdio = 'stdio#0' as ConnectionId

export type { CommandEntry, CommandList } from './events/commands.js'
export { PlanId } from './events/plan-id.js'
export {
  type AskEvent,
  answerParts,
  type QuestionReply
} from './events/question-answers.js'
export type {
  AccountLimits,
  AccountLimitWindow,
  ApprovalChoice,
  ApprovalSubject,
  AskedQuestion,
  Goal,
  GoalResult,
  HeldWork,
  HeldWorkKind,
  ImageRef,
  MessageRole,
  QuestionAnswer,
  QuestionAnswers,
  QuestionOption,
  TurnCause,
  TurnOutcome
} from './events/schema.js'
export { TurnFailure } from './events/schema.js'
export type { ResourceRead, ToolCallResult } from './events/tool-ui.js'
export type {
  DeclaredToolSet,
  Failure,
  JsonValue,
  ProviderId,
  SessionEventInput,
  SessionId,
  SessionSettings
} from './events/values.js'
export type { FailureKind } from './failure.js'
export { HyperFailure } from './failure.js'
export {
  type DecoderState,
  decodeJsonLines,
  type JsonLine
} from './keeper/json-lines.js'
export type { LaunchSpec } from './keeper/port.js'
export type {
  ConnectionId,
  Incarnation,
  MessageAnchor,
  RecordEntry,
  RequestId,
  Seq,
  SourceKey
} from './keeper/record.js'
export { requestId, sourceKey } from './keeper/record.js'
export type {
  CatalogueModel,
  ModelMapping,
  ModelName,
  ModelVariant,
  Option,
  ResolvedSelection,
  Selection
} from './providers/catalogue.js'
export { Catalogue, catalogueSchema } from './providers/catalogue.js'
export type {
  ApprovalAnswer,
  BeforeResume,
  Command,
  CommandsResult,
  Driver,
  Encoded,
  EncodedAction,
  EndRunningWork,
  Fold,
  FoldContext,
  FoldOutput,
  ForkPoint,
  ForkResult,
  ForkSupport,
  HostToolImage,
  HostToolResult,
  HostToolsResult,
  OpenRequest,
  PromptBatch,
  PromptMessage,
  Provider,
  ProviderAgent,
  ProviderCommands,
  ProviderSetup,
  QueuedPromptFormat,
  ReplyDisposition,
  RequestOrigin,
  ResourceResult,
  ResumeHandle,
  SettingsResult,
  StartInput,
  SteerOutcome,
  StrictProvider,
  ToolCallAnswer,
  TurnEndCodec,
  WorkOutput,
  WorkRequest,
  WorkResult
} from './providers/contract.js'
export { imageData, imageMediaType } from './providers/image.js'
export type {
  AccountEvidence,
  ContinueTurnSupport,
  GoalSupport,
  HandoffSupport,
  LimitsEvidence,
  ProviderAccount,
  ProviderModels,
  ProviderSupport,
  ProviderUpdate,
  QuestionSupport,
  SignIn,
  SignInLink,
  SignInNext,
  SignInOutcome,
  UpdateEvidence
} from './providers/index.js'
export type { VersionIssue } from './providers/options.js'
export type {
  InstallEvent,
  InstallResult,
  InstallRun,
  InstallStart,
  ResolvedProviderSetup,
  SetupInfo,
  SignInRequest
} from './providers/setup.js'
export { ToolSocket, type ToolSocketState } from './providers/tool-socket.js'
export type { HistoryFileReader, HistoryRecord } from './usage/history.js'
