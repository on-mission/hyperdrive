[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ReadTurnsInput

# Type Alias: ReadTurnsInput

> **ReadTurnsInput** = `object`

What `readTurns()` takes. With no range it reads the whole conversation.

## Properties

### above?

> `optional` **above?**: `object`

#### messageId

> **messageId**: `string`

***

### after?

> `optional` **after?**: `string`

***

### below?

> `optional` **below?**: `object`

#### messageId

> **messageId**: `string`

***

### fromTurn?

> `optional` **fromTurn?**: [`TurnId`](TurnId.md)

The parts from this turn on; with `original`, a turn before any summary.

***

### original?

> `optional` **original?**: `boolean`

***

### sessionId

> **sessionId**: `string`

***

### signal?

> `optional` **signal?**: `AbortSignal`

***

### toolDetails?

> `optional` **toolDetails?**: `boolean`

Include the saved arguments and result on tool summaries.

***

### toTurn?

> `optional` **toTurn?**: [`TurnId`](TurnId.md)

The parts through this turn; with `original`, a turn before any summary.
