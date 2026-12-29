[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / EncodedAction

# Type Alias: EncodedAction

> **EncodedAction** = [`Encoded`](../interfaces/Encoded.md) \| \{ `note`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \}

A note reaches the fold as a record note `{ type: 'command-note',
commandId, note }`, before the command's later actions are written. When
Keeper refuses one of the command's writes outright, the fold is given a
record note `{ type: 'command-write-refused', commandId, action, code }`
instead of a write outcome, so state set by an earlier note can be undone.
