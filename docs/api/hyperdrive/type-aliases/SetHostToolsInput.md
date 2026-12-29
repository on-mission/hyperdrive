[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SetHostToolsInput

# Type Alias: SetHostToolsInput

> **SetHostToolsInput** = `object`

What `setHostTools()` takes.

## Properties

### hostTools

> **hostTools**: readonly `string`[]

IDs of the tools to make available in this session.

***

### ifBusy?

> `optional` **ifBusy?**: `"fail"` \| `"skip"`

When `'skip'`, returns `{ changed: false, skippedBusy: true }` instead of throwing if the session is not idle. Defaults to `'fail'`.

***

### sessionId

> **sessionId**: `string`
