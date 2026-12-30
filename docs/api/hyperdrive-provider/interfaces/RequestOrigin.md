[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / RequestOrigin

# Interface: RequestOrigin

Which turn, helper thread and caller a request belongs to. Survives replay (Codex, Claude lanes r2).

## Properties

### caller

> `readonly` **caller**: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

e.g. which subagent or tool invocation made the call, when the vendor says.

***

### helperId

> `readonly` **helperId**: `string` \| `null`

***

### owningTurnId?

> `readonly` `optional` **owningTurnId?**: `string` \| `null`

Owning helper turn, distinct from the parent/root turn.

***

### turnId

> `readonly` **turnId**: `string` \| `null`
