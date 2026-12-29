[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / CompactionSlice

# Type Alias: CompactionSlice

> **CompactionSlice** = `object`

The turns a summarizer function is given.

## Properties

### collapsedTurnIds

> **collapsedTurnIds**: [`TurnId`](TurnId.md)[]

***

### collapsedTurns

> **collapsedTurns**: `object`

#### from

> **from**: [`TurnId`](TurnId.md)

#### to

> **to**: [`TurnId`](TurnId.md)

***

### direction

> **direction**: `"above"` \| `"below"`

***

### filesChanged

> **filesChanged**: `string`[]

***

### instructions?

> `optional` **instructions?**: `string`

***

### pivotTurn

> **pivotTurn**: [`TurnId`](TurnId.md)

***

### sessionId

> **sessionId**: `string`

***

### turns

> **turns**: `object`[]

In saved order. A turn appears again when something of it was saved after a later turn began.

#### items

> **items**: [`CompactionTurnItem`](CompactionTurnItem.md)[]

#### turnId

> **turnId**: [`TurnId`](TurnId.md) \| `null`
