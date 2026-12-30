[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SummarizeResult

# Type Alias: SummarizeResult

> **SummarizeResult** = `object`

What `summarize()` returns.

## Properties

### bindingId

> **bindingId**: `string` = `identifierSchema`

***

### collapsedEventIds

> **collapsedEventIds**: `string`[]

***

### collapsedTurnIds

> **collapsedTurnIds**: (`string` & `$brand`\<`"TurnId"`\>)[]

***

### collapsedTurns

> **collapsedTurns**: `object`

#### from

> **from**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`

#### to

> **to**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`

***

### compactionId

> **compactionId**: `string` = `identifierSchema`

***

### composedText

> **composedText**: `string`

***

### direction

> **direction**: `"above"` \| `"below"` = `summarySideSchema`

***

### filesChanged

> **filesChanged**: `string`[]

***

### nativePrefix

> **nativePrefix**: `boolean`

***

### pivotTurn

> **pivotTurn**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`

***

### summary

> **summary**: `string`

***

### transcriptPath

> **transcriptPath**: `string` \| `null`

***

### userMessages

> **userMessages**: `object`[]

#### messageId

> **messageId**: `string`

#### text

> **text**: `string`

#### truncated

> **truncated**: `boolean`

#### turnId

> **turnId**: `string` & `$brand`\<`"TurnId"`\> = `TurnId.schema`
