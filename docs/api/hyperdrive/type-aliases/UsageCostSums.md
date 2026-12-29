[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / UsageCostSums

# Type Alias: UsageCostSums

> **UsageCostSums** = `object`

Cost summed by who produced the number. `unknown` counts the
contributions whose cost is null: each completed turn counted here
with no usage frame or a null cost, and each `byModel` share added
here with a null cost. None of them is treated as free.

## Properties

### estimate

> **estimate**: `number` \| `null`

***

### unknown

> **unknown**: `number`

***

### vendor

> **vendor**: `number` \| `null`
