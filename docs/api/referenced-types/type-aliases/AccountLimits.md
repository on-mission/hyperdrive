[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [referenced-types](../README.md) / AccountLimits

# Type Alias: AccountLimits

> **AccountLimits** = `object`

An account's plan limits, as the vendor reports them.

## Properties

### credits

> **credits**: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`

***

### plan

> **plan**: `string` \| `null`

***

### raw

> **raw**: `JsonValue`

***

### windows

> **windows**: `object`[]

#### fetchedAt

> **fetchedAt**: `number` = `instantSchema`

#### label

> **label**: \{ `text`: `string`; \} \| `null`

#### model

> **model**: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null`

The model a per-model window limits; absent for a plan-wide window.

#### name

> **name**: `string`

#### resetsAt

> **resetsAt**: `number` \| `null`

#### status

> **status**: `string` \| `null`

#### usedPercent

> **usedPercent**: `number` \| `null`

#### windowMinutes

> **windowMinutes**: `number` \| `null`
