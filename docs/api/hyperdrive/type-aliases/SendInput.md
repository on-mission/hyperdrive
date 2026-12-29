[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SendInput

# Type Alias: SendInput

> **SendInput** = `object`

What a send takes.

## Properties

### commandId?

> `optional` **commandId?**: `string`

***

### images?

> `optional` **images?**: readonly [`ImageInput`](ImageInput.md)[]

***

### kind?

> `optional` **kind?**: [`MessageKind`](../../referenced-types/type-aliases/MessageKind.md)

The message's role, as models know it. Default 'user'.

***

### metadata?

> `optional` **metadata?**: `JsonObject`

Opaque consumer data, recorded and returned with the message.

***

### queue?

> `optional` **queue?**: `boolean`

Absent or true: the message is queued. It starts a turn at once when none
is running, and otherwise waits for the running turn to end; it never
steers. False: act now, answering the open question, steering the
running turn, or starting one.

***

### sessionId

> **sessionId**: `string`

***

### text

> **text**: `string`
