[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ForkSessionInput

# Type Alias: ForkSessionInput

> **ForkSessionInput** = `object`

What `forkSession()` takes.

## Properties

### copyHistory?

> `optional` **copyHistory?**: `boolean`

Defaults to true. False starts the child log at the fork marker.

***

### ephemeral?

> `optional` **ephemeral?**: `boolean`

***

### sessionId

> **sessionId**: `string` = `identifierSchema`

***

### throughTurn?

> `optional` **throughTurn?**: `string` & `$brand`\<`"TurnId"`\>
