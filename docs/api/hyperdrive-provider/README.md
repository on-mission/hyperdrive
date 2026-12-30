[**Hyperdrive API**](../README.md)

***

[Hyperdrive API](../README.md) / hyperdrive-provider

# hyperdrive-provider

Everything exported from `@on-mission/hyperdrive/provider`: what a provider
author builds with. An app that uses Hyper needs only
`@on-mission/hyperdrive`.

## Interfaces

- [Driver](interfaces/Driver.md)
- [Encoded](interfaces/Encoded.md)
- [EndRunningWork](interfaces/EndRunningWork.md)
- [Fold](interfaces/Fold.md)
- [FoldContext](interfaces/FoldContext.md)
- [MessageAnchor](interfaces/MessageAnchor.md)
- [ProviderAgent](interfaces/ProviderAgent.md)
- [ProviderCommands](interfaces/ProviderCommands.md)
- [ProviderSetup](interfaces/ProviderSetup.md)
- [RequestOrigin](interfaces/RequestOrigin.md)
- [TurnEndCodec](interfaces/TurnEndCodec.md)

## Type Aliases

- [AccountEvidence](type-aliases/AccountEvidence.md)
- [ApprovalAnswer](type-aliases/ApprovalAnswer.md)
- [AskEvent](type-aliases/AskEvent.md)
- [BeforeResume](type-aliases/BeforeResume.md)
- [Command](type-aliases/Command.md)
- [CommandsResult](type-aliases/CommandsResult.md)
- [ConnectionId](type-aliases/ConnectionId.md)
- [DeclaredToolSet](type-aliases/DeclaredToolSet.md)
- [DecoderState](type-aliases/DecoderState.md)
- [EncodedAction](type-aliases/EncodedAction.md)
- [Failure](type-aliases/Failure.md)
- [FoldOutput](type-aliases/FoldOutput.md)
- [ForkPoint](type-aliases/ForkPoint.md)
- [ForkResult](type-aliases/ForkResult.md)
- [ForkSupport](type-aliases/ForkSupport.md)
- [HistoryFileReader](type-aliases/HistoryFileReader.md)
- [HistoryRecord](type-aliases/HistoryRecord.md)
- [HostToolImage](type-aliases/HostToolImage.md)
- [HostToolResult](type-aliases/HostToolResult.md)
- [HostToolsResult](type-aliases/HostToolsResult.md)
- [Incarnation](type-aliases/Incarnation.md)
- [JsonLine](type-aliases/JsonLine.md)
- [LaunchSpec](type-aliases/LaunchSpec.md)
- [LimitsEvidence](type-aliases/LimitsEvidence.md)
- [ModelMapping](type-aliases/ModelMapping.md)
- [ModelName](type-aliases/ModelName.md)
- [ModelVariant](type-aliases/ModelVariant.md)
- [OpenRequest](type-aliases/OpenRequest.md)
- [PromptBatch](type-aliases/PromptBatch.md)
- [PromptMessage](type-aliases/PromptMessage.md)
- [ProviderAccount](type-aliases/ProviderAccount.md)
- [ProviderId](type-aliases/ProviderId.md)
- [ProviderModels](type-aliases/ProviderModels.md)
- [QuestionReply](type-aliases/QuestionReply.md)
- [QueuedPromptFormat](type-aliases/QueuedPromptFormat.md)
- [RecordEntry](type-aliases/RecordEntry.md)
- [ReplyDisposition](type-aliases/ReplyDisposition.md)
- [RequestId](type-aliases/RequestId.md)
- [ResourceResult](type-aliases/ResourceResult.md)
- [ResumeHandle](type-aliases/ResumeHandle.md)
- [Seq](type-aliases/Seq.md)
- [SessionEventInput](type-aliases/SessionEventInput.md)
- [SessionId](type-aliases/SessionId.md)
- [SessionSettings](type-aliases/SessionSettings.md)
- [SettingsResult](type-aliases/SettingsResult.md)
- [SetupInfo](type-aliases/SetupInfo.md)
- [SignInLink](type-aliases/SignInLink.md)
- [SignInNext](type-aliases/SignInNext.md)
- [SourceKey](type-aliases/SourceKey.md)
- [StartInput](type-aliases/StartInput.md)
- [SteerOutcome](type-aliases/SteerOutcome.md)
- [StrictProvider](type-aliases/StrictProvider.md)
- [ToolCallAnswer](type-aliases/ToolCallAnswer.md)
- [ToolSocketState](type-aliases/ToolSocketState.md)
- [UpdateEvidence](type-aliases/UpdateEvidence.md)
- [VersionIssue](type-aliases/VersionIssue.md)
- [WorkOutput](type-aliases/WorkOutput.md)
- [WorkRequest](type-aliases/WorkRequest.md)
- [WorkResult](type-aliases/WorkResult.md)

## Variables

- [catalogueSchema](variables/catalogueSchema.md)
- [PlanId](variables/PlanId.md)
- [stdio](variables/stdio.md)
- [ToolSocket](variables/ToolSocket.md)

## Functions

- [answerParts](functions/answerParts.md)
- [decodeJsonLines](functions/decodeJsonLines.md)
- [imageData](functions/imageData.md)
- [imageMediaType](functions/imageMediaType.md)
- [requestId](functions/requestId.md)
- [sourceKey](functions/sourceKey.md)

## References

### AccountLimits

Re-exports [AccountLimits](../hyperdrive/type-aliases/AccountLimits.md)

***

### AccountLimitWindow

Re-exports [AccountLimitWindow](../hyperdrive/type-aliases/AccountLimitWindow.md)

***

### ApprovalChoice

Re-exports [ApprovalChoice](../hyperdrive/type-aliases/ApprovalChoice.md)

***

### ApprovalSubject

Re-exports [ApprovalSubject](../hyperdrive/type-aliases/ApprovalSubject.md)

***

### AskedQuestion

Re-exports [AskedQuestion](../hyperdrive/type-aliases/AskedQuestion.md)

***

### Catalogue

Re-exports [Catalogue](../hyperdrive/type-aliases/Catalogue.md)

***

### CatalogueModel

Re-exports [CatalogueModel](../hyperdrive/type-aliases/CatalogueModel.md)

***

### CommandEntry

Re-exports [CommandEntry](../hyperdrive/type-aliases/CommandEntry.md)

***

### CommandList

Re-exports [CommandList](../hyperdrive/type-aliases/CommandList.md)

***

### ContinueTurnSupport

Re-exports [ContinueTurnSupport](../hyperdrive/type-aliases/ContinueTurnSupport.md)

***

### FailureKind

Re-exports [FailureKind](../hyperdrive/type-aliases/FailureKind.md)

***

### Goal

Re-exports [Goal](../hyperdrive/type-aliases/Goal.md)

***

### GoalResult

Re-exports [GoalResult](../hyperdrive/type-aliases/GoalResult.md)

***

### GoalSupport

Re-exports [GoalSupport](../hyperdrive/type-aliases/GoalSupport.md)

***

### HandoffSupport

Re-exports [HandoffSupport](../hyperdrive/type-aliases/HandoffSupport.md)

***

### HeldWork

Re-exports [HeldWork](../hyperdrive/type-aliases/HeldWork.md)

***

### HeldWorkKind

Re-exports [HeldWorkKind](../hyperdrive/type-aliases/HeldWorkKind.md)

***

### HyperFailure

Re-exports [HyperFailure](../hyperdrive/classes/HyperFailure.md)

***

### ImageRef

Re-exports [ImageRef](../hyperdrive/type-aliases/ImageRef.md)

***

### InstallEvent

Re-exports [InstallEvent](../hyperdrive/type-aliases/InstallEvent.md)

***

### InstallResult

Re-exports [InstallResult](../hyperdrive/type-aliases/InstallResult.md)

***

### InstallRun

Re-exports [InstallRun](../hyperdrive/type-aliases/InstallRun.md)

***

### InstallStart

Re-exports [InstallStart](../hyperdrive/type-aliases/InstallStart.md)

***

### JsonValue

Re-exports [JsonValue](../hyperdrive/type-aliases/JsonValue.md)

***

### MessageRole

Re-exports [MessageRole](../hyperdrive/type-aliases/MessageRole.md)

***

### Option

Re-exports [Option](../hyperdrive/type-aliases/Option.md)

***

### Provider

Re-exports [Provider](../hyperdrive/interfaces/Provider.md)

***

### ProviderSupport

Re-exports [ProviderSupport](../hyperdrive/type-aliases/ProviderSupport.md)

***

### ProviderUpdate

Re-exports [ProviderUpdate](../hyperdrive/type-aliases/ProviderUpdate.md)

***

### QuestionAnswer

Re-exports [QuestionAnswer](../hyperdrive/type-aliases/QuestionAnswer.md)

***

### QuestionAnswers

Re-exports [QuestionAnswers](../hyperdrive/type-aliases/QuestionAnswers.md)

***

### QuestionOption

Re-exports [QuestionOption](../hyperdrive/type-aliases/QuestionOption.md)

***

### QuestionSupport

Re-exports [QuestionSupport](../hyperdrive/type-aliases/QuestionSupport.md)

***

### ResolvedProviderSetup

Re-exports [ResolvedProviderSetup](../hyperdrive/type-aliases/ResolvedProviderSetup.md)

***

### ResolvedSelection

Re-exports [ResolvedSelection](../hyperdrive/type-aliases/ResolvedSelection.md)

***

### ResourceRead

Re-exports [ResourceRead](../hyperdrive/type-aliases/ResourceRead.md)

***

### Selection

Re-exports [Selection](../hyperdrive/type-aliases/Selection.md)

***

### SignIn

Re-exports [SignIn](../hyperdrive/type-aliases/SignIn.md)

***

### SignInOutcome

Re-exports [SignInOutcome](../hyperdrive/type-aliases/SignInOutcome.md)

***

### SignInRequest

Re-exports [SignInRequest](../hyperdrive/type-aliases/SignInRequest.md)

***

### ToolCallResult

Re-exports [ToolCallResult](../hyperdrive/type-aliases/ToolCallResult.md)

***

### TurnCause

Re-exports [TurnCause](../hyperdrive/type-aliases/TurnCause.md)

***

### TurnFailure

Re-exports [TurnFailure](../hyperdrive/type-aliases/TurnFailure.md)

***

### TurnOutcome

Re-exports [TurnOutcome](../hyperdrive/type-aliases/TurnOutcome.md)
