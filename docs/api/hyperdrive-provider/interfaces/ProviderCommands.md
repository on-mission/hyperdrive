[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ProviderCommands

# Interface: ProviderCommands

For a harness that can be asked for its commands and skills. One that only
announces its list to a running session gives `agent.announcedCommands`
instead. Either way: one entry per harness row, in the harness's order,
only the fields the harness gave, and the harness's original answer as
`raw`.

## Methods

### list()

> **list**(`input`): `Promise`\<[`CommandList`](../../hyperdrive/type-aliases/CommandList.md)\>

Ask the harness for a folder's list, in a process of the provider's own
that ends with the call and creates no conversation in the harness.
`settings` are a session's own, when the list is for that session: start
the process the way the session's agent is started.

#### Parameters

##### input

###### folder

`string`

###### settings?

[`SessionSettings`](../type-aliases/SessionSettings.md)

###### signal

`AbortSignal`

#### Returns

`Promise`\<[`CommandList`](../../hyperdrive/type-aliases/CommandList.md)\>
