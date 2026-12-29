[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / FoldOutput

# Type Alias: FoldOutput\<Body\>

> **FoldOutput**\<`Body`\> = \{ `commandId`: `string`; `result`: [`HostToolsResult`](../../referenced-types/type-aliases/HostToolsResult.md); `tools`: [`DeclaredToolSet`](DeclaredToolSet.md); `type`: `"host-tools-result"`; \} \| \{ `commandId?`: `string`; `result`: [`SettingsResult`](SettingsResult.md); `type`: `"settings-result"`; \} \| \{ `commandId`: `string`; `outcome`: [`SteerOutcome`](../../referenced-types/type-aliases/SteerOutcome.md); `type`: `"steer-result"`; \} \| \{ `commandId`: `string`; `stopIds?`: readonly `string`[]; `turnId?`: `string`; `type`: `"steer-queued"`; \} \| \{ `commandId`: `string`; `type`: `"steer-cancelled"`; \} \| \{ `commandId`: `string`; `failure`: [`Failure`](Failure.md); `type`: `"steer-unknown"`; \} \| \{ `commandId`: `string`; `images?`: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]; `turnId?`: `string`; `type`: `"steer-delivered"`; \} \| \{ `commandId`: `string`; `result`: [`ForkResult`](../../referenced-types/type-aliases/ForkResult.md); `type`: `"fork-result"`; \} \| \{ `commandId`: `string`; `result`: [`GoalResult`](GoalResult.md) \| \{ `refused`: [`Failure`](Failure.md); \}; `type`: `"goal-result"`; \} \| \{ `commandId`: `string`; `result`: [`CommandsResult`](../../referenced-types/type-aliases/CommandsResult.md); `type`: `"commands-result"`; \} \| \{ `commandId`: `string`; `result`: [`ResourceResult`](../../referenced-types/type-aliases/ResourceResult.md); `type`: `"resource-result"`; \} \| \{ `commandId`: `string`; `result`: [`ToolCallAnswer`](../../referenced-types/type-aliases/ToolCallAnswer.md); `type`: `"tool-call-result"`; \} \| \{ `commandId`: `string`; `result`: [`WorkResult`](../../referenced-types/type-aliases/WorkResult.md); `type`: `"work-result"`; \} \| \{ `event`: [`SessionEventInput`](SessionEventInput.md); `key`: [`SourceKey`](SourceKey.md); `type`: `"event"`; `vendorItemId?`: `string`; \} \| \{ `at?`: `number`; `frame`: [`JsonValue`](JsonValue.md); `key`: [`SourceKey`](SourceKey.md); `label?`: `string`; `type`: `"raw"`; \} \| \{ `event`: [`SessionEventInput`](SessionEventInput.md); `key`: [`SourceKey`](SourceKey.md); `type`: `"final"`; `vendorItemId`: `string`; \} \| \{ `request`: [`RequestId`](RequestId.md); `type`: `"request-opened"`; `what`: [`OpenRequest`](OpenRequest.md); \} \| \{ `how`: `"answered"` \| `"cancelled"` \| `"expired"` \| `"turn-ended"` \| `"abandoned"`; `request`: [`RequestId`](RequestId.md); `type`: `"request-closed"`; \} \| \{ `actionId`: `string`; `bytes`: `Uint8Array`; `connection`: [`ConnectionId`](ConnectionId.md); `request?`: [`RequestId`](RequestId.md); `type`: `"send"`; \} \| \{ `afterMs`: `number`; `armedAt`: [`MessageAnchor`](../interfaces/MessageAnchor.md); `note`: `Uint8Array`; `timerId`: `string`; `type`: `"arm-timer"`; \} \| \{ `timerId`: `string`; `type`: `"cancel-timer"`; \} \| \{ `attributionOnly?`: `true`; `commandId?`: `string`; `helper?`: `true`; `turnId`: `string`; `type`: `"turn-started"`; \} \| \{ `commandId`: `string`; `failure?`: [`Failure`](Failure.md); `type`: `"prompt-rejected"`; \} \| \{ `resume`: [`ResumeHandle`](ResumeHandle.md); `type`: `"vendor-session"`; \} \| \{ `failure?`: [`Failure`](Failure.md); `promptNotStarted?`: `string`; `status`: `"pending-first-turn"` \| `"confirmed"` \| `"missing"` \| `"unknown"`; `type`: `"resume-status"`; \} \| \{ `commandId?`: `string`; `failure?`: [`Failure`](Failure.md); `request`: [`RequestId`](RequestId.md); `status`: [`ReplyDisposition`](../../referenced-types/type-aliases/ReplyDisposition.md); `type`: `"reply-disposition"`; \} \| \{ `failure`: [`Failure`](Failure.md); `options`: readonly `"restart-agent"`[]; `type`: `"problem"`; \} \| \{ `settled`: `false`; `turnId`: `string`; `type`: `"turn-ended"`; \} \| \{ `body`: `Body`; `replayFrom`: \{ `byteOffset`: `number`; `seq`: `Seq`; \}; `settled`: `true`; `turnId`: `string`; `type`: `"turn-ended"`; \}

One thing a fold reports or asks Hyper to do.

## Type Parameters

### Body

`Body` *extends* [`JsonValue`](JsonValue.md)

## Union Members

### Type Literal

\{ `commandId`: `string`; `result`: [`HostToolsResult`](../../referenced-types/type-aliases/HostToolsResult.md); `tools`: [`DeclaredToolSet`](DeclaredToolSet.md); `type`: `"host-tools-result"`; \}

***

### Type Literal

\{ `commandId?`: `string`; `result`: [`SettingsResult`](SettingsResult.md); `type`: `"settings-result"`; \}

***

### Type Literal

\{ `commandId`: `string`; `outcome`: [`SteerOutcome`](../../referenced-types/type-aliases/SteerOutcome.md); `type`: `"steer-result"`; \}

***

### Type Literal

\{ `commandId`: `string`; `stopIds?`: readonly `string`[]; `turnId?`: `string`; `type`: `"steer-queued"`; \}

***

### Type Literal

\{ `commandId`: `string`; `type`: `"steer-cancelled"`; \}

***

### Type Literal

\{ `commandId`: `string`; `failure`: [`Failure`](Failure.md); `type`: `"steer-unknown"`; \}

***

### Type Literal

\{ `commandId`: `string`; `images?`: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]; `turnId?`: `string`; `type`: `"steer-delivered"`; \}

#### commandId

> `readonly` **commandId**: `string`

#### images?

> `readonly` `optional` **images?**: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]

#### turnId?

> `readonly` `optional` **turnId?**: `string`

The turn that actually took the message, if different from its handover turn.

#### type

> `readonly` **type**: `"steer-delivered"`

***

### Type Literal

\{ `commandId`: `string`; `result`: [`ForkResult`](../../referenced-types/type-aliases/ForkResult.md); `type`: `"fork-result"`; \}

***

### Type Literal

\{ `commandId`: `string`; `result`: [`GoalResult`](GoalResult.md) \| \{ `refused`: [`Failure`](Failure.md); \}; `type`: `"goal-result"`; \}

The harness took a goal command (`set-goal`, `pause-goal`,
`resume-goal`, `clear-goal`): the goal it answered with, null when it
answered with none, and the turn the request ran as, where it is one.
Or the harness's refusal.

***

### Type Literal

\{ `commandId`: `string`; `result`: [`CommandsResult`](../../referenced-types/type-aliases/CommandsResult.md); `type`: `"commands-result"`; \}

The harness's answer to a `list-commands` command.

***

### Type Literal

\{ `commandId`: `string`; `result`: [`ResourceResult`](../../referenced-types/type-aliases/ResourceResult.md); `type`: `"resource-result"`; \}

The harness's answer to a `read-resource` command.

***

### Type Literal

\{ `commandId`: `string`; `result`: [`ToolCallAnswer`](../../referenced-types/type-aliases/ToolCallAnswer.md); `type`: `"tool-call-result"`; \}

The harness's answer to a `call-tool` command.

***

### Type Literal

\{ `commandId`: `string`; `result`: [`WorkResult`](../../referenced-types/type-aliases/WorkResult.md); `type`: `"work-result"`; \}

The harness's answer to a `work` command.

***

### Type Literal

\{ `event`: [`SessionEventInput`](SessionEventInput.md); `key`: [`SourceKey`](SourceKey.md); `type`: `"event"`; `vendorItemId?`: `string`; \}

Show and store. The manager shows it only if the entry that PRODUCED
it (not the message it came from) is after the saved marker (D11, r3).
So a message that straddles the marker, or text released by a later
timer note, is shown exactly once. Within a turn, a key already shown
is skipped.

***

### Type Literal

\{ `at?`: `number`; `frame`: [`JsonValue`](JsonValue.md); `key`: [`SourceKey`](SourceKey.md); `label?`: `string`; `type`: `"raw"`; \}

A vendor frame for raw diagnostics and history. It is never a public event.

***

### Type Literal

\{ `event`: [`SessionEventInput`](SessionEventInput.md); `key`: [`SourceKey`](SourceKey.md); `type`: `"final"`; `vendorItemId`: `string`; \}

Output only ADDS to what's shown (O12, settled r4): deltas while an
item streams, then one `final` per vendor item id that SUPERSEDES the
item's earlier content. A display item never spans several vendor
items. So a newer fold can never repeat text already shown: at worst
it replaces an item with that item's final.

***

### Type Literal

\{ `request`: [`RequestId`](RequestId.md); `type`: `"request-opened"`; `what`: [`OpenRequest`](OpenRequest.md); \}

The agent is waiting on us. Answered by a Command, never by a fold
send. A request the fold answers itself (an automatic decline) is
never surfaced as request-opened.

***

### Type Literal

\{ `how`: `"answered"` \| `"cancelled"` \| `"expired"` \| `"turn-ended"` \| `"abandoned"`; `request`: [`RequestId`](RequestId.md); `type`: `"request-closed"`; \}

CONTRACT (r4, Codex lane/Opus r3): when a turn ends, the fold closes
every request that turn opened and nobody answered, with how:
'turn-ended'. Codex 0.177.4 completes a turn with a tool call still
unanswered and never says so. A provider whose vendor drops requests
silently also arms a give-up timer at request-opened, using its
callback budget, and closes the request with 'abandoned' when it
fires. The manager never runs a tool or shows an approval for a
closed request.

***

### Type Literal

\{ `actionId`: `string`; `bytes`: `Uint8Array`; `connection`: [`ConnectionId`](ConnectionId.md); `request?`: [`RequestId`](RequestId.md); `type`: `"send"`; \}

Protocol bytes the fold itself needs to send: the next startup step,
an automatic decline, "method not found". NOT answers to a user's
approval or a tool result: those are Commands.

`actionId` is stable across replays and bundle versions, and unique
per occurrence: anything that recurs includes the vendor request id
it answers (Grok's allow/decline, r2). It is also the vendor request
id when the send is a request (JSON-RPC ids may be strings). The
manager writes it with opId(incarnation, actionId), so a repeat after
a crash is a keeper no-op (D34).

#### actionId

> `readonly` **actionId**: `string`

#### bytes

> `readonly` **bytes**: `Uint8Array`

#### connection

> `readonly` **connection**: [`ConnectionId`](ConnectionId.md)

#### request?

> `readonly` `optional` **request?**: [`RequestId`](RequestId.md)

Automatic reply is discarded if this callback closes first.

#### type

> `readonly` **type**: `"send"`

***

### Type Literal

\{ `afterMs`: `number`; `armedAt`: [`MessageAnchor`](../interfaces/MessageAnchor.md); `note`: `Uint8Array`; `timerId`: `string`; `type`: `"arm-timer"`; \}

Wake me later. `afterMs` counts from the monoMs of the entry being
applied (D38). When it fires, the manager appends `note` (exactly
these bytes) to the record; the fold sees it like any other entry.
A fold ignores a timer-fired note for a timer it does not have armed
(cancelled, or armed by a different bundle).

***

### Type Literal

\{ `timerId`: `string`; `type`: `"cancel-timer"`; \}

***

### Type Literal

\{ `attributionOnly?`: `true`; `commandId?`: `string`; `helper?`: `true`; `turnId`: `string`; `type`: `"turn-started"`; \}

Announces a turn or adds its command attribution once the vendor confirms it.

#### attributionOnly?

> `readonly` `optional` **attributionOnly?**: `true`

The original start can be earlier than the replay boundary.

#### commandId?

> `readonly` `optional` **commandId?**: `string`

#### helper?

> `readonly` `optional` **helper?**: `true`

#### turnId

> `readonly` **turnId**: `string`

#### type

> `readonly` **type**: `"turn-started"`

***

### Type Literal

\{ `commandId`: `string`; `failure?`: [`Failure`](Failure.md); `type`: `"prompt-rejected"`; \}

The harness rejected this prompt, or this continue, before it started a
turn. `failure` is the harness's reason, returned to the caller.

***

### Type Literal

\{ `resume`: [`ResumeHandle`](ResumeHandle.md); `type`: `"vendor-session"`; \}

***

### Type Literal

\{ `failure?`: [`Failure`](Failure.md); `promptNotStarted?`: `string`; `status`: `"pending-first-turn"` \| `"confirmed"` \| `"missing"` \| `"unknown"`; `type`: `"resume-status"`; \}

#### failure?

> `readonly` `optional` **failure?**: [`Failure`](Failure.md)

#### promptNotStarted?

> `readonly` `optional` **promptNotStarted?**: `string`

Set only when the vendor explicitly rejected this prompt before executing it.

#### status

> `readonly` **status**: `"pending-first-turn"` \| `"confirmed"` \| `"missing"` \| `"unknown"`

#### type

> `readonly` **type**: `"resume-status"`

***

### Type Literal

\{ `commandId?`: `string`; `failure?`: [`Failure`](Failure.md); `request`: [`RequestId`](RequestId.md); `status`: [`ReplyDisposition`](../../referenced-types/type-aliases/ReplyDisposition.md); `type`: `"reply-disposition"`; \}

#### commandId?

> `readonly` `optional` **commandId?**: `string`

When present, only this answer command received the disposition.

#### failure?

> `readonly` `optional` **failure?**: [`Failure`](Failure.md)

Original harness error when it refuses an answer.

#### request

> `readonly` **request**: [`RequestId`](RequestId.md)

#### status

> `readonly` **status**: [`ReplyDisposition`](../../referenced-types/type-aliases/ReplyDisposition.md)

#### type

> `readonly` **type**: `"reply-disposition"`

***

### Type Literal

\{ `failure`: [`Failure`](Failure.md); `options`: readonly `"restart-agent"`[]; `type`: `"problem"`; \}

The protocol is in a state this fold cannot continue from (a reply it
cannot match, a broken connection mid-handshake). The session stops
being driven and is reported with options; it never just stalls (r3, Opus r2).

***

### Type Literal

\{ `settled`: `false`; `turnId`: `string`; `type`: `"turn-ended"`; \}

`settled` only when the main turn AND every helper turn ended and
nothing is half-received (D10). `replayFrom` is the first byte a fold
starting from `body` must read.
A turn settles at the vendor's own end-of-turn signal when it has one
(Grok stdio: the session/prompt result, 19-24 ms after turn_completed;
no quiet-period timer). Messages that arrive after it (Grok's summary
notifications ~2.3 s later) are display-only events for the ended turn
and never reopen it or move it back (r4, D54).

***

### Type Literal

\{ `body`: `Body`; `replayFrom`: \{ `byteOffset`: `number`; `seq`: `Seq`; \}; `settled`: `true`; `turnId`: `string`; `type`: `"turn-ended"`; \}
