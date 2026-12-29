[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Command

# Type Alias: Command

> **Command** = \{ `context?`: `string`; `messages`: [`PromptBatch`](PromptBatch.md); `type`: `"prompt-batch"`; \} \| \{ `tools`: [`DeclaredToolSet`](DeclaredToolSet.md); `type`: `"set-host-tools"`; \} \| \{ `type`: `"list-commands"`; \} \| \{ `server`: `string`; `type`: `"read-resource"`; `uri`: `string`; \} \| \{ `arguments?`: \{\[`key`: `string`\]: [`JsonValue`](JsonValue.md); \}; `server`: `string`; `tool`: `string`; `type`: `"call-tool"`; \} \| \{ `request`: [`WorkRequest`](../../referenced-types/type-aliases/WorkRequest.md); `type`: `"work"`; \} \| \{ `ephemeral`: `boolean`; `point`: [`ForkPoint`](ForkPoint.md); `type`: `"fork"`; \} \| \{ `context?`: `string`; `images?`: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]; `kind?`: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md); `text`: `string`; `type`: `"prompt"`; \} \| \{ `images?`: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]; `kind?`: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md); `text`: `string`; `type`: `"steer"`; \} \| \{ `instructions?`: `string`; `type`: `"compact"`; \} \| \{ `turn`: \{ `outcome`: [`TurnOutcome`](TurnOutcome.md); `turnId`: `string`; \}; `type`: `"continue"`; \} \| \{ `objective`: `string`; `tokenBudget?`: `number`; `type`: `"set-goal"`; \} \| \{ `type`: `"pause-goal"`; \} \| \{ `type`: `"resume-goal"`; \} \| \{ `type`: `"clear-goal"`; \} \| \{ `reason?`: `"stop"` \| `"follow-up"`; `type`: `"interrupt"`; \} \| \{ `answer`: [`ApprovalAnswer`](../../referenced-types/type-aliases/ApprovalAnswer.md); `request`: [`RequestId`](RequestId.md); `type`: `"answer"`; \} \| \{ `reply`: [`QuestionReply`](QuestionReply.md); `request`: [`RequestId`](RequestId.md); `type`: `"reply"`; \} \| \{ `request`: [`RequestId`](RequestId.md); `result`: [`HostToolAnswer`](../../referenced-types/type-aliases/HostToolAnswer.md); `type`: `"tool-result"`; \} \| \{ `settings`: [`SessionSettings`](SessionSettings.md); `type`: `"set-model"`; \}

One thing Hyper asks a driver to encode.

## Union Members

### Type Literal

\{ `context?`: `string`; `messages`: [`PromptBatch`](PromptBatch.md); `type`: `"prompt-batch"`; \}

#### context?

> `readonly` `optional` **context?**: `string`

A pending handoff, as for a single `prompt`.

#### messages

> `readonly` **messages**: [`PromptBatch`](PromptBatch.md)

#### type

> `readonly` **type**: `"prompt-batch"`

***

### Type Literal

\{ `tools`: [`DeclaredToolSet`](DeclaredToolSet.md); `type`: `"set-host-tools"`; \}

***

### Type Literal

\{ `type`: `"list-commands"`; \}

Ask the running agent for its commands and skills. It starts no turn.

***

### Type Literal

\{ `server`: `string`; `type`: `"read-resource"`; `uri`: `string`; \}

Read a resource from one of the agent's MCP servers with the harness's
own call. A read like `list-commands`: no turn, nothing saved; the fold
reports the answer as `resource-result`. Only sent to a provider whose
`support.toolUi.readResource` is true.

***

### Type Literal

\{ `arguments?`: \{\[`key`: `string`\]: [`JsonValue`](JsonValue.md); \}; `server`: `string`; `tool`: `string`; `type`: `"call-tool"`; \}

Call a tool on one of the agent's MCP servers with the harness's own
call, for the consumer and not the model: no turn, nothing saved, and the
harness's own permission checks where it has them. The fold reports the
answer as `tool-call-result`. Only sent to a provider whose
`support.toolUi.callTool` is true.

***

### Type Literal

\{ `request`: [`WorkRequest`](../../referenced-types/type-aliases/WorkRequest.md); `type`: `"work"`; \}

Ask the running agent about the work it holds, or use one of its own
controls for it. The fold reports the answer as `work-result`.

***

### Type Literal

\{ `ephemeral`: `boolean`; `point`: [`ForkPoint`](ForkPoint.md); `type`: `"fork"`; \}

***

### Type Literal

\{ `context?`: `string`; `images?`: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]; `kind?`: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md); `text`: `string`; `type`: `"prompt"`; \}

#### context?

> `readonly` `optional` **context?**: `string`

A pending handoff that goes with this prompt, given only to a driver
that declares `handoffAsItem`. Send it as an item of its own in front
of the message, where the harness takes several items; `text` is the
message as the consumer gave it.

#### images?

> `readonly` `optional` **images?**: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]

#### kind?

> `readonly` `optional` **kind?**: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md)

The message's role. Absent means a user's.

#### text

> `readonly` **text**: `string`

#### type

> `readonly` **type**: `"prompt"`

***

### Type Literal

\{ `images?`: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]; `kind?`: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md); `text`: `string`; `type`: `"steer"`; \}

#### images?

> `readonly` `optional` **images?**: readonly [`ImageRef`](../../referenced-types/type-aliases/ImageRef.md)[]

#### kind?

> `readonly` `optional` **kind?**: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md)

The message's role. Absent means a user's.

#### text

> `readonly` **text**: `string`

#### type

> `readonly` **type**: `"steer"`

***

### Type Literal

\{ `instructions?`: `string`; `type`: `"compact"`; \}

Ask the harness to compact its own context, with its own trigger. The
provider writes a `compact-requested` note before the bytes when its fold
can't tell a requested compaction from the wire alone. Its compaction
events for this attempt carry `commandId` and `trigger: 'manual'`, and
its turn starts with this command's id (`turn-started.commandId`).
Refuse with `turn-running` where sending during a turn would end that
turn.

***

### Type Literal

\{ `turn`: \{ `outcome`: [`TurnOutcome`](TurnOutcome.md); `turnId`: `string`; \}; `type`: `"continue"`; \}

Carry on the session's last turn with no new message, on the harness's
own continue path. `turn` is that turn as Hyper recorded it. The fold
marks the turn that follows `startedBy: { kind: 'continue', turnId }`.
Refuse with kind `invalid-request` (and the harness's code in
`vendorCode`) when the harness has nothing to continue. Only sent to a
provider whose `support.continueTurn` is not false.

***

### Type Literal

\{ `objective`: `string`; `tokenBudget?`: `number`; `type`: `"set-goal"`; \}

The consumer's goal calls, in the harness's own form: a call where the
harness has one, else its typed command as a turn. The fold answers
each with `goal-result` once the harness has taken it. Refuse with
`turn-running` where the request is a turn and one runs. Only sent to a
provider whose `support.goals` is not false, and only `pause-goal`,
`resume-goal` or a `tokenBudget` where the support says so.

***

### Type Literal

\{ `type`: `"pause-goal"`; \}

***

### Type Literal

\{ `type`: `"resume-goal"`; \}

***

### Type Literal

\{ `type`: `"clear-goal"`; \}

***

### Type Literal

\{ `reason?`: `"stop"` \| `"follow-up"`; `type`: `"interrupt"`; \}

***

### Type Literal

\{ `answer`: [`ApprovalAnswer`](../../referenced-types/type-aliases/ApprovalAnswer.md); `request`: [`RequestId`](RequestId.md); `type`: `"answer"`; \}

An approval's answer.

***

### Type Literal

\{ `reply`: [`QuestionReply`](QuestionReply.md); `request`: [`RequestId`](RequestId.md); `type`: `"reply"`; \}

A question's answer, `reply`: `answers` keyed by the ask's question ids
and `text`, the same answers as one text. Send the harness its own
answer shape built from `answers`, or `text` when the harness is
answered by a message. Or `{ declined: true }`: send the harness its own
way of saying no answer is coming; a harness that is answered by a
message gets nothing, and the provider closes the ask itself (a note its
fold reads, emitting a declined `question.answered` and
`request-closed`).

***

### Type Literal

\{ `request`: [`RequestId`](RequestId.md); `result`: [`HostToolAnswer`](../../referenced-types/type-aliases/HostToolAnswer.md); `type`: `"tool-result"`; \}

Also used for "interrupted, outcome unknown" (wording from the app). One path for every tool reply (r3).

***

### Type Literal

\{ `settings`: [`SessionSettings`](SessionSettings.md); `type`: `"set-model"`; \}

Refuse with `restart-required` for settings the harness applies only at launch.
