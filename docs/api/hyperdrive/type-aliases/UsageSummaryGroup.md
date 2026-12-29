[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / UsageSummaryGroup

# Type Alias: UsageSummaryGroup

> **UsageSummaryGroup** = `object`

Usage totals for one provider and model.

## Properties

### costUsd

> **costUsd**: [`UsageCostSums`](UsageCostSums.md)

Sums include `byModel` shares, as `tokens` does.

***

### model

> **model**: `string` \| `null`

The model that answered, or the session model when the turn has no
usage. Null when a usage frame names no model.

***

### name

> **name**: [`NamedModel`](../../referenced-types/type-aliases/NamedModel.md) \| `null`

`model`'s name, from the provider's own mapping; null with `model`.

***

### provider

> **provider**: `string`

***

### tokens

> **tokens**: `UsageTokenSums`

Vendor token counts. Hyper never estimates a token count. Sums
include `byModel` shares of turns counted under another model.

***

### turns

> **turns**: `number`

Turns with a `turn.completed` in the window, each counted once under
its main model. A model seen only in other turns' `byModel` has
`turns: 0`. The `turnsWith…` counts belong to the group where the
turn is counted. A share's gaps are in `tokens` `missing` and
`costUsd.unknown` of the share's group.

***

### turnsWithIncompleteTokens

> **turnsWithIncompleteTokens**: `number`

Turns that have a usage frame but no token total: `total` is null
and `input` or `output` is null, so the turn is not in `tokens.total`.

***

### turnsWithoutCost

> **turnsWithoutCost**: `number`

Turns that have a usage frame and a null cost. A turn with no usage
frame is `turnsWithoutUsage`, not this. `costUsd.unknown` counts both.

***

### turnsWithoutUsage

> **turnsWithoutUsage**: `number`
