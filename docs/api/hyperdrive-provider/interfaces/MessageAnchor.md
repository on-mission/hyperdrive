[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / MessageAnchor

# Interface: MessageAnchor

Where a message or note begins. A chunk can hold several messages, so
the seq alone is not enough. `byteOffset` is ABSOLUTE within the entry's
bytes, even when replay starts partway into that entry, so anchors never
move between attaches (a real Codex read: messages at 0 and 1098).
Notes can be anchors too.

## Properties

### byteOffset

> `readonly` **byteOffset**: `number`

***

### connection

> `readonly` **connection**: `"note"` \| [`ConnectionId`](../type-aliases/ConnectionId.md)

***

### dir

> `readonly` **dir**: `"in"` \| `"out"` \| `"note"`

***

### incarnation

> `readonly` **incarnation**: [`Incarnation`](../type-aliases/Incarnation.md)

***

### seq

> `readonly` **seq**: `number`
