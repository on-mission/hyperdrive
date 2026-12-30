[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / BeforeResume

# Type Alias: BeforeResume

> **BeforeResume** = `object`

A goal call the harness takes for a stopped conversation before it
resumes it, so the call starts no goal work.

## Properties

### command

> `readonly` **command**: `Extract`\<[`Command`](Command.md), \{ `type`: `"pause-goal"` \| `"clear-goal"`; \}\>

***

### commandId

> `readonly` **commandId**: `string`
