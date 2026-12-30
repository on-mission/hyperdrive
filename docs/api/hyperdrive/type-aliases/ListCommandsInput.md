[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ListCommandsInput

# Type Alias: ListCommandsInput

> **ListCommandsInput** = (\{ `folder?`: `never`; `provider?`: `never`; `sessionId`: `string`; \} \| \{ `folder`: `string`; `provider`: `string`; `sessionId?`: `never`; \}) & `object`

What `listCommands()` takes: a session, or a provider and a folder.

## Type Declaration

### signal?

> `optional` **signal?**: `AbortSignal`
