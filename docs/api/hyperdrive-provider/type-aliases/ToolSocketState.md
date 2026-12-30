[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ToolSocketState

# Type Alias: ToolSocketState

> **ToolSocketState** = `object`

JSON state to keep in a provider's settled-turn body for same-process replay.

## Properties

### calls

> **calls**: `Record`\<`string`, `Call`\>

***

### decoders

> **decoders**: `Record`\<`string`, \{ `anchor`: `Anchor` \| `null`; `bytes`: `number`[]; \}\>

***

### initialized?

> `optional` **initialized?**: `Record`\<`string`, `true`\>

***

### listChanged?

> `optional` **listChanged?**: `boolean`

Optional for bodies saved before live list changes were supported.

***

### pending?

> `optional` **pending?**: `NonNullable`\<`ToolSocketState`\[`"selected"`\]\>\[`"tools"`\]

***

### selected?

> `optional` **selected?**: `object`

#### hash

> **hash**: `string`

#### name?

> `optional` **name?**: `string`

#### tools

> **tools**: `object`[]
