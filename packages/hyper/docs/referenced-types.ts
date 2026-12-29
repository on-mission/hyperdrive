/**
 * Types that appear in the API but that `@on-mission/hyperdrive` doesn't
 * export by name. They are listed so the reference is complete.
 *
 * @module referenced-types
 */

export type { SwitchSessionInput } from '../src/conversation/handoff.js'
export type { ConversationTurn } from '../src/conversation/turn-index.js'
export type { ServedManager } from '../src/endpoint/server.js'
export type { NamedModel } from '../src/events/model-name.js'
export type {
  AccountLimits,
  AccountLimitWindow,
  ImageRef,
  MessageKind,
  SendRoute,
  StopResult
} from '../src/events/schema.js'
export type {
  ChangeSelectionInput,
  DeleteSessionInput,
  ForkSessionInput,
  ForkSessionResult,
  SessionView,
  StartSessionInput,
  UnreadableSession
} from '../src/events/session-types.js'
export type { SubscribeInput } from '../src/manager/types.js'
export type { ModelMapping, ModelName } from '../src/providers/catalogue.js'
export type {
  ApprovalAnswer,
  BuiltInProvider,
  CommandsResult,
  Encoded,
  ForkResult,
  HostToolResult as HostToolAnswer,
  HostToolsResult,
  ReplyDisposition,
  ResourceResult,
  SteerOutcome,
  ToolCallAnswer,
  WorkRequest,
  WorkResult
} from '../src/providers/contract.js'
export type {
  HandoffSupport,
  LimitsEvidence,
  SignInLink,
  SignInOutcome
} from '../src/providers/index.js'
export type { InstallRun } from '../src/providers/install.js'
export type { VersionIssue } from '../src/providers/options.js'
export type { ImmediateInstall, SignInRequest } from '../src/providers/setup.js'
export type { HistoryFileReader, HistoryRecord } from '../src/usage/history.js'
