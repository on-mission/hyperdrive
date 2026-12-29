[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / HostToolCall

# Type Alias: HostToolCall

> **HostToolCall** = `object`

One call to an app's tool.

## Properties

### caller

> **caller**: [`HostToolCaller`](HostToolCaller.md)

***

### callId

> **callId**: `string`

***

### input

> **input**: `Record`\<`string`, `unknown`\>

***

### sessionId

> **sessionId**: `string`

***

### signal

> **signal**: `AbortSignal`

***

### tool

> **tool**: `string`

The app-facing tool ID, or its name when no ID was declared.

***

### turnId

> **turnId**: `string` \| `null`
