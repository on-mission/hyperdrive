[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ProviderAgent

# Interface: ProviderAgent\<State, Body\>

How to launch a harness and speak to it.

## Type Parameters

### State

`State`

### Body

`Body` *extends* [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

## Properties

### asksCommands?

> `readonly` `optional` **asksCommands?**: `"when-running"` \| `"always"`

Set when the running agent can be asked for its commands and skills:
the driver encodes `list-commands` and the fold reports the answer as
`commands-result`. The command is a read: its bytes are written and
nothing is saved. `always`: a session's agent is started to be asked.
`when-running`: a session whose agent is not running is answered by
`commands.list` with the session's settings, and its agent stays stopped.

***

### beforeResume?

> `readonly` `optional` **beforeResume?**: readonly (`"pause-goal"` \| `"clear-goal"`)[]

Goal calls the harness takes for a stopped conversation before it
resumes it (`StartInput.beforeResume`). Such a call on a stopped agent
starts the agent with it instead of resuming first. Absent: none.

***

### driver

> `readonly` **driver**: [`Driver`](Driver.md)\<`State`, [`EncodedAction`](../type-aliases/EncodedAction.md)\>

Translate a command into bytes or notes for the record.

***

### fold

> `readonly` **fold**: [`Fold`](Fold.md)\<`State`, `Body`, [`StartInput`](../type-aliases/StartInput.md)\<`Body`\>\>

Rebuild protocol state from the ordered agent record.

***

### forkRunsIn?

> `readonly` `optional` **forkRunsIn?**: `"source"` \| `"candidate"`

Where the native fork command must run, when the harness offers it.

***

### steerMayStaySilent?

> `readonly` `optional` **steerMayStaySilent?**: `boolean`

Set this if the harness may accept a steer and never report it again; Stop then doesn't wait for it once the interrupted turn has ended.

***

### takeoverVersion

> `readonly` **takeoverVersion**: `number`

Raise when changing turn IDs, request IDs, source keys, worker frames or tool relays incompatibly, or takeover may make approvals unanswerable or repeat tools.

***

### turnEnd

> `readonly` **turnEnd**: [`TurnEndCodec`](TurnEndCodec.md)\<`Body`\>

Read the state saved at the end of a settled turn.

## Methods

### announcedCommands()?

> `optional` **announcedCommands**(`state`): `"pending"` \| [`CommandList`](../../hyperdrive/type-aliases/CommandList.md) \| `null`

The commands and skills the running agent last announced, read from its
fold state. Pure. For a harness that announces its list and cannot be
asked. `pending`: the agent is still starting and its announcement is
to come. Null: none is known and none is coming, as when this fold took
over an agent whose announcement it never read.

#### Parameters

##### state

`State`

#### Returns

`"pending"` \| [`CommandList`](../../hyperdrive/type-aliases/CommandList.md) \| `null`

***

### checkSettings()?

> `optional` **checkSettings**(`input`): `void`

Check that requested settings can be encoded before a session changes.

#### Parameters

##### input

###### model

`string`

###### settings

`Readonly`\<`Record`\<`string`, `string` \| `boolean`\>\>

#### Returns

`void`

***

### endRunningWork()?

> `optional` **endRunningWork**(): [`EndRunningWork`](EndRunningWork.md)

Ends what the agent is running, before Hyper stops the agent. Hyper
stops an agent by ending the one command it launched and, on macOS and
Linux, that command's process group. Give this when the harness starts
work outside that group, such as shell commands in a group of their
own: they would keep running after the agent is gone, and nothing could
reach them then. Called each time Hyper stops a running agent of this
provider (close, stopEverything, stopAgent, deleteSession, restartAgent,
a provider switch), whether or not this host was driving it.

#### Returns

[`EndRunningWork`](EndRunningWork.md)

***

### hostToolChanges()?

> `optional` **hostToolChanges**(`input`): `"next-message"` \| `"restart"` \| `"live-now"`

How this running incarnation accepts a change to the consumer's tools.

#### Parameters

##### input

###### body

[`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

###### state

`State`

###### takeoverVersion?

`number`

#### Returns

`"next-message"` \| `"restart"` \| `"live-now"`

***

### isProcessLocalResume()?

> `optional` **isProcessLocalResume**(`resume`): `boolean`

Whether a saved handle is usable only in the process that created it.

#### Parameters

##### resume

[`ResumeHandle`](../type-aliases/ResumeHandle.md)

#### Returns

`boolean`

***

### launchSpec()

> **launchSpec**(`input`): [`LaunchSpec`](../type-aliases/LaunchSpec.md) \| `Promise`\<[`LaunchSpec`](../type-aliases/LaunchSpec.md)\>

Build the executable, arguments and environment at launch time.

#### Parameters

##### input

[`StartInput`](../type-aliases/StartInput.md)\<`Body`\>

#### Returns

[`LaunchSpec`](../type-aliases/LaunchSpec.md) \| `Promise`\<[`LaunchSpec`](../type-aliases/LaunchSpec.md)\>

***

### recoveredPromptStarts()?

> `optional` **recoveredPromptStarts**(`state`): readonly `object`[]

Saved evidence that a submitted prompt belongs to a completed turn.

#### Parameters

##### state

`State`

#### Returns

readonly `object`[]
