[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [referenced-types](../README.md) / AccountLimitWindow

# Type Alias: AccountLimitWindow

> **AccountLimitWindow** = `object`

One limit of a plan and how much of it is used.

## Properties

### fetchedAt

> **fetchedAt**: `number` = `instantSchema`

***

### label

> **label**: \{ `text`: `string`; \} \| `null`

***

### model

> **model**: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null`

The model a per-model window limits; absent for a plan-wide window.

***

### name

> **name**: `string`

***

### resetsAt

> **resetsAt**: `number` \| `null`

***

### status

> **status**: `string` \| `null`

***

### usedPercent

> **usedPercent**: `number` \| `null`

***

### windowMinutes

> **windowMinutes**: `number` \| `null`
