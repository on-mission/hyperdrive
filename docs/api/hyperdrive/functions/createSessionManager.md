[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / createSessionManager

# Function: createSessionManager()

> **createSessionManager**\<`Tools`\>(`options`): `Promise`\<[`SessionManager`](../type-aliases/SessionManager.md)\>

Opens a data folder and returns its session manager. Finds agents still
running there. Starts no agent and no work. One manager at a time can hold
a folder.

## Type Parameters

### Tools

`Tools` *extends* readonly [`HostTool`](../type-aliases/HostTool.md)[]

## Parameters

### options

[`SessionManagerOptions`](../type-aliases/SessionManagerOptions.md)\<`Tools`\>

## Returns

`Promise`\<[`SessionManager`](../type-aliases/SessionManager.md)\>
