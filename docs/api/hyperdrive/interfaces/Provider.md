[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Provider

# Interface: Provider\<State, Body, Method\>

A harness that any Hyper consumer can supply as a plain object.

## Type Parameters

### State

`State` = `unknown`

### Body

`Body` *extends* [`JsonValue`](../type-aliases/JsonValue.md) = [`JsonValue`](../type-aliases/JsonValue.md)

### Method

`Method` *extends* `string` = `string`

## Properties

### account

> `readonly` **account**: [`ProviderAccount`](../../hyperdrive-provider/type-aliases/ProviderAccount.md)\<`Method`\>

Account evidence and explicitly available account operations.

***

### agent

> `readonly` **agent**: [`ProviderAgent`](../../hyperdrive-provider/interfaces/ProviderAgent.md)\<`State`, `Body`\>

How to launch and speak to this harness.

***

### commands?

> `readonly` `optional` **commands?**: [`ProviderCommands`](../../hyperdrive-provider/interfaces/ProviderCommands.md)

The harness's commands and skills. Required when `support.commands` is not false.

***

### company

> `readonly` **company**: `string`

The company or project behind the harness.

***

### displayName

> `readonly` **displayName**: `string`

The name a consumer shows for this provider.

***

### id

> `readonly` **id**: `string`

Stable name a session saves to find this provider on reopen.

***

### models?

> `readonly` `optional` **models?**: `Partial`\<[`ProviderModels`](../../hyperdrive-provider/type-aliases/ProviderModels.md)\> & `object`

Optional model catalogue and model-name reader.

#### Type Declaration

##### parseModelId?

> `optional` **parseModelId?**: (`vendorId`) => [`ModelName`](../../hyperdrive-provider/type-aliases/ModelName.md)\<[`ModelVariant`](../../hyperdrive-provider/type-aliases/ModelVariant.md)\>

###### Parameters

###### vendorId

`string`

###### Returns

[`ModelName`](../../hyperdrive-provider/type-aliases/ModelName.md)\<[`ModelVariant`](../../hyperdrive-provider/type-aliases/ModelVariant.md)\>

***

### queuedPromptFormat?

> `readonly` `optional` **queuedPromptFormat?**: `"content-blocks"`

How the driver accepts several queued messages in one dispatch.
The driver writes one operation and confirms the shared command ID.

***

### setup?

> `readonly` `optional` **setup?**: [`ProviderSetup`](../../hyperdrive-provider/interfaces/ProviderSetup.md)

Install offer and optional install actions.

***

### support

> `readonly` **support**: [`ProviderSupport`](../type-aliases/ProviderSupport.md)

Capabilities the provider reports to consumers.

***

### usageHistory?

> `optional` **usageHistory?**: () => [`HistoryFileReader`](../../hyperdrive-provider/type-aliases/HistoryFileReader.md)

Optional reader for usage the harness saved itself.

#### Returns

[`HistoryFileReader`](../../hyperdrive-provider/type-aliases/HistoryFileReader.md)

## Methods

### close()?

> `optional` **close**(): `Promise`\<`void`\>

Release what this provider's services hold when the manager closes or detaches. The provider can be used again.

#### Returns

`Promise`\<`void`\>

***

### configure()?

> `optional` **configure**(`input`): `void`

Receive what the session manager chose: the Node that runs helper
programs, and the consumer's report function, for a problem no call
returns. It does nothing when the consumer gave none. A provider never
writes to the process's own stdout or stderr.

#### Parameters

##### input

###### nodeBinary

`string`

###### report

(`diagnostic`) => `void`

#### Returns

`void`

***

### deleteScratch()?

> `optional` **deleteScratch**(`input`): `Promise`\<`"skipped"` \| `"deleted"`\>

Called after an owned scratch agent stops. Preserve its usage before deleting it.

#### Parameters

##### input

###### nodeBinary

`string`

###### preserveUsage

(`records`) => `Promise`\<`void`\>

###### settings

[`SessionSettings`](../../hyperdrive-provider/type-aliases/SessionSettings.md)

###### vendorSessionId

`string`

#### Returns

`Promise`\<`"skipped"` \| `"deleted"`\>

***

### startsCommand()?

> `optional` **startsCommand**(`text`): `boolean`

The harness's own rule for a message that runs one of its commands or
skills: true when it would dispatch this text as a command were it sent
alone. The session manager sends such a queued message as a turn of its
own, in queue order, and never in one request with other messages.
Absent: no rule, and queued messages are sent together as
`queuedPromptFormat` allows.

#### Parameters

##### text

`string`

#### Returns

`boolean`
