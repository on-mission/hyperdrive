[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ProviderSupport

# Type Alias: ProviderSupport

> **ProviderSupport** = `object`

What a provider says its harness can do. Every field is required.

## Properties

### approvalNotes

> `readonly` **approvalNotes**: `boolean`

True when some of the harness's decline choices can carry a note to the
model. A fact for consumers, not a check: each choice's `takesNote` is
the truth for its request.

***

### changeModel

> `readonly` **changeModel**: `boolean`

True when a live or stored session can switch to another model.

***

### commands

> `readonly` **commands**: `false` \| \{ `withoutSession`: `boolean`; \}

False when the harness lists no commands or skills. Otherwise
`withoutSession` says whether a folder's list can be read with no
session, without creating a conversation in the harness.

***

### commandsFromText

> `readonly` **commandsFromText**: `boolean`

True when the harness runs its own commands or skills from a message's
text, in whatever form it takes them: `/name …`, or `$name` for a Codex
skill. False: a command typed as a message reaches the model as words.
The provider's `startsCommand` states the rule for text that must be
sent as a turn of its own; Codex has none, since `$name` works anywhere
in the text. Each listed command's `invoke` is the text that runs it.

***

### compaction

> `readonly` **compaction**: `false` \| \{ `instructions`: `boolean`; `whileTurnRuns`: `"waits"` \| `"refused"` \| `"joins"`; \}

The harness's own compaction, asked for with `compact()`, or false when
the provider can't ask for it. `instructions`: the harness takes a text
on what to keep. `whileTurnRuns`: what a request does during a running
turn. `waits`: the harness holds it and compacts after the turn.
`refused`: the call is refused and nothing is sent. `joins`: the
harness compacts at once, inside the running turn: the compaction's
events go on that turn and the call resolves when the compaction ends.

***

### continueTurn

> `readonly` **continueTurn**: [`ContinueTurnSupport`](ContinueTurnSupport.md)

Whether the harness can carry on a cut-off turn with no new message
(`continueTurn()`), by how that turn ended: Stop, a failure, or the
loss of the harness process. False: it has no such path. True for an
ending means the path exists, not that every such turn can be
continued; the harness can still refuse.

***

### fork

> `readonly` **fork**: `object`

#### ephemeral

> `readonly` **ephemeral**: `boolean`

#### latest

> `readonly` **latest**: `boolean`

#### throughTurn

> `readonly` **throughTurn**: `boolean`

***

### goals

> `readonly` **goals**: [`GoalSupport`](GoalSupport.md)

The harness's goals (`setGoal()` and the rest), or false when the
provider can't set one. Facts for consumers, not checks.

***

### handoff

> `readonly` **handoff**: [`HandoffSupport`](../../referenced-types/type-aliases/HandoffSupport.md)

`inlineContext`: a new session's first turn carries the session's
`appendSystemPrompt` in front of its text, because the vendor takes
that context only inline. A handoff delivered as that first turn
reaches the model as context, a blank line, then the handoff.
Required, and true only together with `deliver`.

***

### harnessOptions?

> `readonly` `optional` **harnessOptions?**: `object`

Native option paths reserved by Hyper; absent when no carrier exists.
`wholeValueKeys` are options that hold protected paths and may still be
given as one value that is not an object, such as a file path. The
provider refuses the start when it has to write a protected path into one.

#### protectedKeys

> `readonly` **protectedKeys**: readonly `string`[]

#### wholeValueKeys?

> `readonly` `optional` **wholeValueKeys?**: readonly `string`[]

***

### hostTools

> `readonly` **hostTools**: `false` \| `"changeable"` \| `"fixed"`

`fixed`: a session keeps the tools it started with. This is the
provider's capability. A socket that is down does not flip it to false.

***

### images?

> `readonly` `optional` **images?**: `object`

Images accepted in prompts; steer and path support are provider-specific.

#### kinds?

> `readonly` `optional` **kinds?**: readonly [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md)[]

The roles whose messages may carry images. Absent means every role in
`messageKinds`. A message of another role with images is refused
before anything is recorded.

#### paths?

> `readonly` `optional` **paths?**: `boolean`

#### steer

> `readonly` **steer**: `boolean`

***

### limitReset

> `readonly` **limitReset**: `"exact"` \| `"derived"` \| `"none"`

Where a `limit-reached` failure's `resetsAt` comes from. `exact`: the
harness gives the instant. `derived`: read from the harness's own words
about this refusal (a clock time or a duration). `none`: in the forms
seen the harness never says, so `resetsAt` is null and `planLimits()`
may know; a time the harness does give is still passed on. A fact for
consumers, not a check: each failure's `resetsAt` is the truth.

***

### messageKinds

> `readonly` **messageKinds**: readonly [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md)[]

The roles a message sent to a live session may take, as the harness
accepts them. A role not listed is refused before anything is recorded.

***

### questions

> `readonly` **questions**: [`QuestionSupport`](QuestionSupport.md)

What the harness's questions can hold, or false when it never asks one.
Facts for consumers, not checks: each `question` event is the truth. A
session that turns its question tool off (`vendorTools.questions: 'off'`)
asks none.

***

### toolImages

> `readonly` **toolImages**: `false` \| \{ `hostTools`: `boolean`; \}

Images in tool results; false when the provider never puts one on a
`tool.completed`. `hostTools`: the harness passes an image a host tool
returns to the model as an image; whether a given model can see it is
not Hyper's fact. A fact for consumers, not a check: Hyper sends the
image either way.

***

### toolUi

> `readonly` **toolUi**: `false` \| \{ `callTool`: `boolean`; `readResource`: `boolean`; \}

Pages an MCP server declares for its tools (MCP Apps), or false when the
provider never carries them. Otherwise a tool call's `tool.completed`
carries the declared `page`, and `readResource` and `callTool` say
whether the harness can read a server's resource and call a server's
tool for the consumer, with no turn. A fact for consumers, not a check.

***

### turnDiff

> `readonly` **turnDiff**: `boolean`

True when the harness itself sends a diff of what a turn changed and
the provider passes it on as `turn.diff`. False: no `turn.diff` is
ever written. A provider never builds one from edits or snapshots.

***

### vendorTools

> `readonly` **vendorTools**: `object`

#### changeable

> `readonly` **changeable**: `boolean`

False: a session keeps the choices it started with.

#### helpers

> `readonly` **helpers**: readonly `z.output`\<*typeof* `vendorToolsSchema`\>\[`"helpers"`\][]

#### memory?

> `readonly` `optional` **memory?**: readonly (`"leave"` \| `"off"`)[]

#### questions

> `readonly` **questions**: readonly `z.output`\<*typeof* `vendorToolsSchema`\>\[`"questions"`\][]

***

### vendorTurns

> `readonly` **vendorTurns**: `boolean`

True when the vendor can start a turn on its own, with no prompt from
the session manager, and the provider records each one as a
`turn.started` with `startedBy: { kind: 'vendor' }`. A fact for
consumers, not a check: the manager refuses no such turn. Some vendors
do it only while a run the consumer started is still going (Cursor,
continuing a goal), never from idle. Such a turn is a running turn like any other: a
message sent with `queue: false` steers or interrupts it, Stop stops it, and another
sender's message is delivered as during any turn.

***

### work

> `readonly` **work**: `false` \| \{ `cancel`: readonly [`HeldWorkKind`](HeldWorkKind.md)[]; `cancelAll`: `boolean`; `kinds`: readonly [`HeldWorkKind`](HeldWorkKind.md)[]; `list`: readonly [`HeldWorkKind`](HeldWorkKind.md)[]; `queuedControls`: readonly (`"reorder"` \| `"edit"` \| `"start"`)[]; `readOutput`: `boolean`; `resumesOnReopen`: `boolean`; `survivesRestart`: readonly [`HeldWorkKind`](HeldWorkKind.md)[]; \}

The work the harness holds outside the turn being watched (see
`HeldWork`). False: the harness holds none an app can see.
- `kinds`: what it reports as `work.changed` / `work.ended`.
- `list`: the kinds the harness can be asked for now; `listWork` reads
  the others from the session's own record.
- `cancel`: the kinds its own cancel reaches.
- `cancelAll`: the harness's only control is "cancel everything"
  (`cancelAllWork`).
- `readOutput`: it gives a task's output on request.
- `queuedControls`: its own controls for queued messages.
- `survivesRestart`: what the harness keeps when its agent restarts.
- `resumesOnReopen`: reopening the session can start held work by
  itself (a schedule, a queued message, a goal).
Facts for consumers, not checks; a call the harness refuses throws.
