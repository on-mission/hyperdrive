[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / RestoreResult

# Type Alias: RestoreResult

> **RestoreResult** = `object`

What `restoreTo()` returns.

## Properties

### bindingId

> **bindingId**: `string` = `identifierSchema`

***

### discardedEventIds

> **discardedEventIds**: `string`[]

***

### discardedTurnIds

> **discardedTurnIds**: (`string` & `$brand`\<`"TurnId"`\>)[]

***

### discardedTurns

> **discardedTurns**: `object`

#### from

> **from**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`

#### to

> **to**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`

***

### keptTurnIds

> **keptTurnIds**: (`string` & `$brand`\<`"TurnId"`\>)[]

***

### nativePrefix

> **nativePrefix**: `boolean`

***

### pivotTurn

> **pivotTurn**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`

***

### restorationId

> **restorationId**: `string` = `identifierSchema`

***

### restoredMessageText

> **restoredMessageText**: `string`
