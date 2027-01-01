[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SessionManager

# Type Alias: SessionManager

> **SessionManager** = `object`

Starts, controls and reads sessions. Get one from
`createSessionManager()`.

## Properties

### answerApproval

> **answerApproval**: (`input`) => `Promise`\<\{ `outcome`: [`ApprovalResolved`](ApprovalResolved.md)\[`"outcome"`\]; \}\>

Answers one open approval. A repeat of the same `commandId` with the
same approval and choice returns once the first answer has closed it.
It resolves when the request closes, with no deadline or timer; if the
vendor never reports a sent answer's result, Stop, turn end, or process
loss closes it as `unknown`. `note` is text for the model: it goes, as
given, into the harness's own field for it, and only with a choice that
`takesNote`; otherwise it is refused with `invalid-request`. `content`
is what the person filled in: it goes, as given and unchecked, with a
choice that has a `contentSchema`, and is refused the same way with any
other.

#### Parameters

##### input

`object` & (\{ `choiceId`: `string`; `content?`: `JsonObject`; `note?`: `string`; `response?`: `never`; \} \| \{ `choiceId?`: `never`; `content?`: `never`; `note?`: `never`; `response`: `JsonValue`; \})

#### Returns

`Promise`\<\{ `outcome`: [`ApprovalResolved`](ApprovalResolved.md)\[`"outcome"`\]; \}\>

***

### answerQuestion

> **answerQuestion**: (`input`) => `Promise`\<[`AnswerResult`](AnswerResult.md)\>

Answers one open ask, every question in one go, keyed by question id.
Refused with `invalid-request` when an answer does not fit the ask, and
with `unsupported-by-provider` (capability `questions`) only when the
provider declares no questions. A repeat of the same `commandId` with
the same input returns the first result and never sends twice.

#### Parameters

##### input

[`AnswerQuestionInput`](AnswerQuestionInput.md)

#### Returns

`Promise`\<[`AnswerResult`](AnswerResult.md)\>

***

### ask

> **ask**: (`input`) => `Promise`\<[`AskResult`](AskResult.md)\>

Asks a side question: with the conversation's context, and without
changing it. It is asked in a temporary fork that is deleted afterwards,
or in a temporary new conversation given the handoff text where the
conversation can't be forked. A stopped agent is not started for it.
Refused with `turn-running` while the
session is busy. The fork has the session's tools and folder; a host tool
it calls gets this session's id and `turnId: null`. Throws when it asks a
question or for permission.

#### Parameters

##### input

[`AskInput`](AskInput.md)

#### Returns

`Promise`\<[`AskResult`](AskResult.md)\>

***

### callTool

> **callTool**: (`input`) => `Promise`\<[`ToolCallResult`](ToolCallResult.md)\>

Calls a tool on one of the session's MCP servers with the harness's own
call, for a page and not the model, through the session's running
agent. The harness applies its own permission checks where it has
them; an approval it asks for arrives as any approval does. No turn
starts and nothing is recorded. Refused when the agent is not running.
Throws `unsupported-by-provider` with capability `toolUi` when the
provider has no such call.

#### Parameters

##### input

[`CallToolInput`](CallToolInput.md)

#### Returns

`Promise`\<[`ToolCallResult`](ToolCallResult.md)\>

***

### cancelAllWork

> **cancelAllWork**: (`input`) => `Promise`\<[`WorkReply`](WorkReply.md)\>

Calls the harness's own "cancel everything" (`support.work.cancelAll`),
for a harness that offers nothing finer. Needs the agent running.

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`WorkReply`](WorkReply.md)\>

***

### cancelInstall

> **cancelInstall**: (`input`) => `Promise`\<`void`\>

Cancels a running install.

#### Parameters

##### input

###### provider

`string`

###### runId

`string`

#### Returns

`Promise`\<`void`\>

***

### cancelWork

> **cancelWork**: (`input`) => `Promise`\<[`WorkReply`](WorkReply.md)\>

Calls the harness's own cancel for one held item (`support.work.cancel`)
and returns its reply. The item's end arrives as `work.ended`. Needs the
session's agent running; Hyper doesn't start it, since starting can start
held work.

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

###### workId

`string`

#### Returns

`Promise`\<[`WorkReply`](WorkReply.md)\>

***

### changeSelection

> **changeSelection**: (`input`) => `Promise`\<[`ResolvedSelection`](ResolvedSelection.md)\>

Changes the session's model, settings or harness options.

#### Parameters

##### input

[`ChangeSelectionInput`](ChangeSelectionInput.md)

#### Returns

`Promise`\<[`ResolvedSelection`](ResolvedSelection.md)\>

***

### checkForUpdate

> **checkForUpdate**: (`input`) => `Promise`\<[`ProviderUpdate`](ProviderUpdate.md) \| `null`\>

Asks whether a newer version exists. Installs nothing. Null: the
provider cannot say.

#### Parameters

##### input

###### provider

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`ProviderUpdate`](ProviderUpdate.md) \| `null`\>

***

### clearGoal

> **clearGoal**: (`input`) => `Promise`\<[`GoalResult`](GoalResult.md)\>

Clears the session's goal. Where the harness takes it as a typed
command it is a turn of its own and is refused while a turn runs (stop
the turn, then clear); elsewhere it is taken at any time and a running
turn finishes. Otherwise as `setGoal()`.

#### Parameters

##### input

###### commandId?

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`GoalResult`](GoalResult.md)\>

***

### close

> **close**: (`options?`) => `Promise`\<`void`\>

Stops every agent and releases the data folder.

#### Parameters

##### options?

[`StopWait`](StopWait.md)

#### Returns

`Promise`\<`void`\>

***

### compact

> **compact**: (`input`) => `Promise`\<[`CompactResult`](CompactResult.md)\>

Asks the harness to compact its own context, in place, with its own
summary. Resolves when the compaction has ended, with its outcome. No
message is recorded. Refused with `unsupported-by-provider` (capability
`compaction`) when the provider can't ask for it or can't take
`instructions`, and with `invalid-request` (refusal `turn-running`)
where `support.compaction.whileTurnRuns` is `refused` and a turn runs.
Where it is `joins`, a request during a turn compacts inside that turn
and resolves when the compaction ends, with that turn's id.
A repeat of the same `commandId` returns the first result.

#### Parameters

##### input

[`CompactInput`](CompactInput.md)

#### Returns

`Promise`\<[`CompactResult`](CompactResult.md)\>

***

### continueTurn

> **continueTurn**: (`input`) => `Promise`\<[`ContinueTurnResult`](ContinueTurnResult.md)\>

Asks the harness to carry on the session's last turn with no new
message, on the harness's own continue path. The work is a new turn with
no user message, whose `turn.started` carries
`startedBy: { kind: 'continue', turnId }`. Resolves as a send that starts
a turn does: `handed-over` or `started`. It releases a Stop hold once
that turn has begun, so waiting messages follow it.

Refused with `unsupported-by-provider` (capability `continueTurn`) when
the provider has no continue, and with `invalid-request` when a turn is
running, a question or approval is open, the session has no turn, or the
harness says there is nothing to continue (its own code in
`vendorCode`). After a refusal nothing has changed. A repeat of the same
`commandId` returns the first outcome and never continues twice. Hyper
never calls this itself.

#### Parameters

##### input

###### commandId?

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`ContinueTurnResult`](ContinueTurnResult.md)\>

***

### dataDirectory

> `readonly` **dataDirectory**: `string`

The data folder this manager holds.

***

### declineQuestion

> **declineQuestion**: (`input`) => `Promise`\<[`AnswerResult`](AnswerResult.md)\>

Declines one open ask: no answer is coming. The provider sends its
harness's own refusal, or closes the ask itself when the harness is
answered by a message. Resolves with `declined` once the ask has closed,
so a message sent next is a message. The same one-per-ask rule and
replay by `commandId` as `answerQuestion()`.

#### Parameters

##### input

[`DeclineQuestionInput`](DeclineQuestionInput.md)

#### Returns

`Promise`\<[`AnswerResult`](AnswerResult.md)\>

***

### deleteSession

> **deleteSession**: (`input`) => `Promise`\<`void`\>

Stops the session's agent and deletes the session.

#### Parameters

##### input

[`DeleteSessionInput`](DeleteSessionInput.md) & [`StopWait`](StopWait.md)

#### Returns

`Promise`\<`void`\>

***

### detach

> **detach**: () => `Promise`\<`void`\>

Releases the data folder and leaves the agents running. Open the folder
again to take them back.

#### Returns

`Promise`\<`void`\>

***

### editWork

> **editWork**: (`input`) => `Promise`\<[`WorkReply`](WorkReply.md)\>

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

###### text

`string`

###### workId

`string`

#### Returns

`Promise`\<[`WorkReply`](WorkReply.md)\>

***

### forkSession

> **forkSession**: (`input`) => `Promise`\<[`ForkSessionResult`](ForkSessionResult.md)\>

Copies the conversation into a new session, through a finished turn or
as it stands now.

#### Parameters

##### input

[`ForkSessionInput`](ForkSessionInput.md)

#### Returns

`Promise`\<[`ForkSessionResult`](ForkSessionResult.md)\>

***

### getSession

> **getSession**: (`input`) => `Promise`\<[`UnreadableSession`](UnreadableSession.md) & `object` \| [`SessionView`](SessionView.md) & `object`\>

The session's current state. Reads no history.

#### Parameters

##### input

###### sessionId

`string`

#### Returns

`Promise`\<[`UnreadableSession`](UnreadableSession.md) & `object` \| [`SessionView`](SessionView.md) & `object`\>

***

### handoff

> **handoff**: (`input`) => `Promise`\<[`HandoffResult`](HandoffResult.md)\>

Builds the text that would carry the conversation to another provider.
Changes nothing.

#### Parameters

##### input

###### history?

`"active"` \| `"all"`

`active`, the default, begins at the turn the harness last compacted
in, after its own summary when it gave one. `all` is everything the
conversation shows.

###### limits?

[`HandoffLimits`](HandoffLimits.md) \| `false`

How the text is shortened. What is left out has its default; `false`
leaves no turn out and cuts nothing.

###### model?

`string`

###### provider

`string`

###### sessionId

`string`

###### summary?

`true` \| \{ `words?`: `number`; \}

#### Returns

`Promise`\<[`HandoffResult`](HandoffResult.md)\>

***

### install

> **install**: (`input`) => `Promise`\<[`InstallStart`](InstallStart.md)\>

Installs a provider. `run.result` says how it ended.

#### Parameters

##### input

###### provider

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`InstallStart`](InstallStart.md)\>

***

### leftAtOpen

> **leftAtOpen**: () => `Promise`\<readonly [`LeftAtOpen`](LeftAtOpen.md)[]\>

When each session's last turn ran, and whether Hyper cut it off. A
snapshot from opening the data folder, read from the logs.

#### Returns

`Promise`\<readonly [`LeftAtOpen`](LeftAtOpen.md)[]\>

***

### listCatalogue

> **listCatalogue**: (`input`) => `Promise`\<[`Catalogue`](Catalogue.md)\>

The provider's models and their options. `refresh` asks the provider
again.

#### Parameters

##### input

###### provider

`string`

###### refresh?

`boolean`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`Catalogue`](Catalogue.md)\>

***

### listCommands

> **listCommands**: (`input`) => `Promise`\<[`CommandList`](CommandList.md)\>

The commands and skills the harness lists, asked now; Hyper keeps no
copy. With `sessionId`: the session's list. A harness that only
announces its list to a running session (Grok, Antigravity) needs the
session's agent, which is started if it isn't running; no turn starts.
With `provider` and `folder`: a folder's list with no session, where
`support.commands.withoutSession` is true. Throws
`unsupported-by-provider` with capability `commands` when the provider
lists nothing, and `commands.withoutSession` when it cannot list
without a session.

#### Parameters

##### input

[`ListCommandsInput`](ListCommandsInput.md)

#### Returns

`Promise`\<[`CommandList`](CommandList.md)\>

***

### listSessions

> **listSessions**: () => `Promise`\<readonly [`SessionListEntry`](SessionListEntry.md)[]\>

Every session in the data folder. Reads no history.

#### Returns

`Promise`\<readonly [`SessionListEntry`](SessionListEntry.md)[]\>

***

### listWork

> **listWork**: (`input`) => `Promise`\<[`ListWorkResult`](ListWorkResult.md)\>

The work the session's harness is holding: running tasks, schedules and
queued messages (see `HeldWork`). While the agent runs, the kinds the
harness can list (`support.work.list`) are asked of it now; every other
kind, and every kind while the agent is not running, comes from the
session's record: what the harness last reported and hasn't ended.
Never starts the agent: starting it can start held work. Throws
`unsupported-by-provider` with capability `work` when the provider
reports no held work.

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`ListWorkResult`](ListWorkResult.md)\>

***

### pauseGoal

> **pauseGoal**: (`input`) => `Promise`\<[`GoalResult`](GoalResult.md)\>

Pauses the session's goal: kept, not pursued. A running turn finishes.
Refused with `unsupported-by-provider` (capability `goalPause`) where
the harness has no pause. Otherwise as `setGoal()`, at any time.

#### Parameters

##### input

###### commandId?

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`GoalResult`](GoalResult.md)\>

***

### planLimits

> **planLimits**: (`input`) => `Promise`\<[`AccountLimits`](AccountLimits.md) \| `null`\>

The plan's limits, read now; null means there are no plan limits to report.

#### Parameters

##### input

###### provider

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`AccountLimits`](AccountLimits.md) \| `null`\>

***

### planSwitch

> **planSwitch**: (`input`) => `Promise`\<[`SwitchPlan`](SwitchPlan.md)\>

What `switchSession()` to this provider would do. Changes nothing.

#### Parameters

##### input

###### model?

`string`

###### provider

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`SwitchPlan`](SwitchPlan.md)\>

***

### read

> **read**: (`input`, `onEntry`) => `Promise`\<`object` & `Partial`\<[`SequencePosition`](SequencePosition.md)\>\>

Plays the session's log as it stood when the read began, in order.
`types` keeps only those entry types. The result is the full read
filtered to that list: same snapshot, order, ids, and anchors.

#### Parameters

##### input

`object` & (\{ `after?`: `string` \| [`ConversationCursor`](ConversationCursor.md) \| `null`; `before?`: `string`; `entries?`: `never`; `maxDecodeBytes?`: `never`; `messages?`: `number`; `types?`: readonly [`SharedEntry`](SharedEntry.md)\[`"type"`\][]; \} \| \{ `after`: [`ConversationCursor`](ConversationCursor.md); `before?`: `never`; `entries`: `number`; `maxDecodeBytes?`: `never`; `messages?`: `never`; `types?`: readonly [`SharedEntry`](SharedEntry.md)\[`"type"`\][]; \} \| \{ `after?`: `never`; `before?`: [`ConversationCursor`](ConversationCursor.md); `entries`: `number`; `maxDecodeBytes?`: `number`; `messages?`: `never`; `types`: readonly \[[`SharedEntry`](SharedEntry.md)\[`"type"`\], `...(...)[(...)][]`\]; \})

##### onEntry

(`entry`) => `void` \| `Promise`\<`void`\>

#### Returns

`Promise`\<`object` & `Partial`\<[`SequencePosition`](SequencePosition.md)\>\>

***

### readConversation

> **readConversation**: (`input`) => `Promise`\<\{ `activeFrom?`: [`ActiveFrom`](ActiveFrom.md); `historyVersion?`: [`HistoryVersion`](HistoryVersion.md); `items`: [`ConversationItem`](ConversationItem.md)[]; `turns`: [`ConversationTurn`](ConversationTurn.md)[]; \}\>

Reads a conversation, or the turns from `fromTurn` to `toTurn`, into
memory. For a long conversation use `read()` with `messages`, or
`readTurns()`.

#### Parameters

##### input

###### fromTurn?

[`TurnId`](TurnId.md)

###### sessionId

`string`

###### toTurn?

[`TurnId`](TurnId.md)

#### Returns

`Promise`\<\{ `activeFrom?`: [`ActiveFrom`](ActiveFrom.md); `historyVersion?`: [`HistoryVersion`](HistoryVersion.md); `items`: [`ConversationItem`](ConversationItem.md)[]; `turns`: [`ConversationTurn`](ConversationTurn.md)[]; \}\>

***

### readResource

> **readResource**: (`input`) => `Promise`\<[`ResourceRead`](ResourceRead.md)\>

Reads a resource, such as the page a tool call's `page` names, from one
of the session's MCP servers with the harness's own call, through the
session's running agent. No turn starts, the model sees nothing, and
nothing is recorded. Refused when the agent is not running: Hyper starts
none for it. Throws `unsupported-by-provider` with capability `toolUi`
when the provider has no such call.

#### Parameters

##### input

[`ReadResourceInput`](ReadResourceInput.md)

#### Returns

`Promise`\<[`ResourceRead`](ResourceRead.md)\>

***

### readTurns

> **readTurns**: (`input`) => `AsyncGenerator`\<[`ConversationPart`](ConversationPart.md), \{ `activeFrom?`: [`ActiveFrom`](ActiveFrom.md); `historyVersion?`: [`HistoryVersion`](HistoryVersion.md); \}, `undefined`\>

Its return value carries the history version taken when the read began;
absent through an endpoint whose server predates it: not cacheable.

#### Parameters

##### input

[`ReadTurnsInput`](ReadTurnsInput.md)

#### Returns

`AsyncGenerator`\<[`ConversationPart`](ConversationPart.md), \{ `activeFrom?`: [`ActiveFrom`](ActiveFrom.md); `historyVersion?`: [`HistoryVersion`](HistoryVersion.md); \}, `undefined`\>

***

### readWorkOutput

> **readWorkOutput**: (`input`) => `Promise`\<[`WorkOutputResult`](WorkOutputResult.md)\>

A task's output, as the harness gives it (`support.work.readOutput`).

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

###### workId

`string`

#### Returns

`Promise`\<[`WorkOutputResult`](WorkOutputResult.md)\>

***

### releaseQueue

> **releaseQueue**: (`input`) => `Promise`\<[`ReleaseQueueResult`](ReleaseQueueResult.md)\>

Clears Stop and reopen/failure holds so waiting queued messages can
deliver again, returning `released` or `idle` when nothing was held.
Never sends a message or answers an open question.

#### Parameters

##### input

###### commandId?

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`ReleaseQueueResult`](ReleaseQueueResult.md)\>

***

### reorderWork

> **reorderWork**: (`input`) => `Promise`\<[`WorkReply`](WorkReply.md)\>

The harness's own controls for its queued messages, where
`support.work.queuedControls` lists them: `reorderWork` puts them in the
given order, `editWork` replaces one's text, `startWork` starts one now.
Each needs the session's agent running.

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

###### workIds

readonly `string`[]

#### Returns

`Promise`\<[`WorkReply`](WorkReply.md)\>

***

### restartAgent

> **restartAgent**: (`input`) => `Promise`\<\{ `restarted`: `true`; \}\>

Restarts the agent of a session whose `failure` offers `restart-agent`
(an agent on another Keeper protocol, for one): the old Keeper is
stopped and a fresh harness resumes the same vendor conversation. It
sends no message and requires a saved resume target. A session without a
failure returns success immediately. Concurrent calls share one restart.
Hyper never calls this itself.

#### Parameters

##### input

`object` & [`StopWait`](StopWait.md)

#### Returns

`Promise`\<\{ `restarted`: `true`; \}\>

***

### restoreTo

> **restoreTo**: (`input`) => `Promise`\<[`RestoreResult`](RestoreResult.md)\>

Takes the conversation back to an earlier turn.

#### Parameters

##### input

[`RestoreInput`](RestoreInput.md)

#### Returns

`Promise`\<[`RestoreResult`](RestoreResult.md)\>

***

### resumeGoal

> **resumeGoal**: (`input`) => `Promise`\<[`GoalResult`](GoalResult.md)\>

Resumes a paused goal, which starts work again. Refused as
`pauseGoal()`.

#### Parameters

##### input

###### commandId?

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`GoalResult`](GoalResult.md)\>

***

### send

> **send**: (`input`) => `Promise`\<[`SendRoute`](SendRoute.md)\>

Sends one message: it answers the open question, steers the running
turn, or hands over a prompt, and returns what is known. One sent with
`queue` true only ever returns `queued`, at once. Repeating the same
`commandId` with the same input never sends it twice; a prompt's route
can advance from queued to handed-over to started as evidence arrives.

#### Parameters

##### input

[`SendInput`](SendInput.md)

#### Returns

`Promise`\<[`SendRoute`](SendRoute.md)\>

***

### setGoal

> **setGoal**: (`input`) => `Promise`\<[`GoalResult`](GoalResult.md)\>

Gives the session a goal, which starts work: the harness keeps working
toward the objective until it judges it met. Where the harness takes a
goal as a typed command (`support.goals.setStartsTurn`) the request is a
turn of its own and the work happens in it; where it starts turns by
itself (`acrossTurns`) they are recorded as `startedBy: vendor`.
Resolves once the harness has taken the request, not when the goal
ends. No message is recorded. `objective` is passed as given; empty is
`invalid-request`. Refused with `invalid-request` (refusal
`turn-running`) while a turn runs or a question is open, and with
`unsupported-by-provider` (capability `goals`, or `goalTokenBudget` for
a `tokenBudget` the harness can't take). A goal that already exists is
the harness's to replace or refuse. After Stop a goal may still be
active, and the next message resumes it; starting a stopped agent whose
harness pursues goals across turns (`send()`, a restart, a relaunch)
may restart the loop. A repeat of the same `commandId` returns the first
result and sends nothing twice.

#### Parameters

##### input

###### commandId?

`string`

###### objective

`string`

###### sessionId

`string`

###### tokenBudget?

`number`

#### Returns

`Promise`\<[`GoalResult`](GoalResult.md)\>

***

### setHostTools

> **setHostTools**: (`input`) => `Promise`\<[`SetHostToolsResult`](SetHostToolsResult.md)\>

Changes which of the app's tools the session has, in the same
conversation.

#### Parameters

##### input

[`SetHostToolsInput`](SetHostToolsInput.md)

#### Returns

`Promise`\<[`SetHostToolsResult`](SetHostToolsResult.md)\>

***

### setup

> **setup**: (`input`) => `Promise`\<[`ResolvedProviderSetup`](ResolvedProviderSetup.md)\>

How to install and sign in to a provider, with the install offer for
this machine. Changes nothing.

#### Parameters

##### input

###### provider

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`ResolvedProviderSetup`](ResolvedProviderSetup.md)\>

***

### startSession

> **startSession**: (`input`) => `Promise`\<\{ `sessionId`: `string`; \}\>

Starts a session: one conversation with one agent in one folder. `prompt`
is its first message.

#### Parameters

##### input

[`StartSessionInput`](StartSessionInput.md)

#### Returns

`Promise`\<\{ `sessionId`: `string`; \}\>

***

### startSignIn

> **startSignIn**: (`input`) => `Promise`\<[`SignIn`](SignIn.md)\>

Starts a sign-in and returns the link or code to show.

#### Parameters

##### input

[`SignInRequest`](SignInRequest.md) & `object`

#### Returns

`Promise`\<[`SignIn`](SignIn.md)\>

***

### startWork

> **startWork**: (`input`) => `Promise`\<[`WorkReply`](WorkReply.md)\>

#### Parameters

##### input

###### sessionId

`string`

###### signal?

`AbortSignal`

###### workId

`string`

#### Returns

`Promise`\<[`WorkReply`](WorkReply.md)\>

***

### status

> **status**: (`input`) => `Promise`\<[`ProviderStatus`](ProviderStatus.md)\>

Asks the provider now whether it is installed and signed in.

#### Parameters

##### input

###### provider

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`ProviderStatus`](ProviderStatus.md)\>

***

### stop

> **stop**: (`input`) => `Promise`\<[`StopResult`](StopResult.md)\>

Interrupts the open turn and returns `stopped`, or `idle` when there
was none. A repeat of the same `commandId` returns the first result.

#### Parameters

##### input

###### commandId?

`string`

###### sessionId

`string`

#### Returns

`Promise`\<[`StopResult`](StopResult.md)\>

***

### stopEverything

> **stopEverything**: (`options?`) => `Promise`\<`void`\>

Stops every agent. The manager stays open.

#### Parameters

##### options?

[`StopWait`](StopWait.md)

#### Returns

`Promise`\<`void`\>

***

### submitSignIn

> **submitSignIn**: (`input`) => `Promise`\<`void`\>

Hands a running sign-in what its vendor asks for after the link, such as
a code.

#### Parameters

##### input

###### inputs

`Record`\<`string`, `string`\>

###### provider

`string`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<`void`\>

***

### subscribe

> **subscribe**: (`input`, `listener`) => `Promise`\<[`SubscriptionStop`](SubscriptionStop.md)\>

Delivers a session's entries after `after`, then new ones as they
happen. Returns a function that ends the subscription. An entry is
delivered once the listener has finished with the one before.

#### Parameters

##### input

[`SubscribeInput`](SubscribeInput.md)

##### listener

(`entry`) => `void` \| `Promise`\<`void`\>

#### Returns

`Promise`\<[`SubscriptionStop`](SubscriptionStop.md)\>

***

### summarize

> **summarize**: (`input`) => `Promise`\<[`SummarizeResult`](SummarizeResult.md)\>

Replaces part of the conversation with a summary.

#### Parameters

##### input

[`SummarizeInput`](SummarizeInput.md)

#### Returns

`Promise`\<[`SummarizeResult`](SummarizeResult.md)\>

***

### summarizeRange

> **summarizeRange**: (`input`) => `Promise`\<[`SummarizeRangeResult`](SummarizeRangeResult.md)\>

Writes a summary of part of the conversation and returns it. Changes
nothing.

#### Parameters

##### input

[`SummarizeRangeInput`](SummarizeRangeInput.md)

#### Returns

`Promise`\<[`SummarizeRangeResult`](SummarizeRangeResult.md)\>

***

### switchSession

> **switchSession**: (`input`) => `Promise`\<[`SwitchResult`](SwitchResult.md)\>

Moves the session to another provider. It is refused, with nothing
changed, until the switch is logged; once it is, it resolves. A handoff
the destination provider could not take yet is `delivery: pending`: it goes out
before the next message, and a later switch, back included, replaces
it. `throughEventId` is the last entry the handoff depends on
(`Handoff.through`); a different one now means it is stale.

#### Parameters

##### input

[`SwitchSessionInput`](SwitchSessionInput.md) & [`StopWait`](StopWait.md)

#### Returns

`Promise`\<[`SwitchResult`](SwitchResult.md)\>

***

### usageHistory

> **usageHistory**: (`input`) => `Promise`\<[`UsageHistory`](UsageHistory.md)\>

The user's whole usage of each provider with a history reader, read
from the vendors' own history files, with the part Hyper ran marked.
Reads those files only when called: asking the user first is the
caller's job.

#### Parameters

##### input

###### since?

`number`

###### timeZone

`string`

#### Returns

`Promise`\<[`UsageHistory`](UsageHistory.md)\>

***

### versionsInUse

> **versionsInUse**: () => `Promise`\<[`HyperVersions`](HyperVersions.md)\>

The versions this folder's sessions and running agents use. Compare with
a new release's `takeoverCompatibility()` before you update.

#### Returns

`Promise`\<[`HyperVersions`](HyperVersions.md)\>
