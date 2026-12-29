[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / HostTools

# Type Alias: HostTools\<Tools\>

> **HostTools**\<`Tools`\> = `object`

An app's tools and the one function that answers them. Tools declared
apart from this object need `as const`, or `tool` is a plain string and
no longer narrows `input`.

## Type Parameters

### Tools

`Tools` *extends* readonly [`HostTool`](HostTool.md)[]

## Properties

### call

> **call**: (`call`) => `Promise`\<[`HostToolResult`](HostToolResult.md)\>

#### Parameters

##### call

[`HostToolCallOf`](HostToolCallOf.md)\<`Tools`\>

#### Returns

`Promise`\<[`HostToolResult`](HostToolResult.md)\>

***

### helpers

> **helpers**: `"allow"` \| \{ `refuse`: `string`; \}

What a vendor's own helper gets: the tools, or this text.

***

### messages?

> `optional` **messages?**: [`HostToolMessages`](HostToolMessages.md)

`undefined` is the same as leaving it out: every default applies.

***

### name

> **name**: `string`

***

### timeoutMs?

> `optional` **timeoutMs?**: `number`

***

### tools

> **tools**: `Tools`

***

### toolTimeoutsMs?

> `optional` **toolTimeoutsMs?**: `Readonly`\<`Record`\<`string`, `number`\>\>

Overrides the host deadline for tool IDs.
