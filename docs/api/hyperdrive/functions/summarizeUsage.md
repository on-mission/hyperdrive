[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / summarizeUsage

# Function: summarizeUsage()

> **summarizeUsage**(`input`): `Promise`\<[`UsageSummary`](../type-aliases/UsageSummary.md)\>

Sum Hyper's own session logs by provider and model.

A turn counts when its `turn.completed` falls in `[since, now]`, under
the provider of the binding that was active when it ran. Its
usage is the last `usage` for that turn with `at <= now`, in log
order; a repeated event replaces the earlier one and is not added.
A non-empty `byModel` splits that turn's tokens and cost across the
entries' models. The turn still counts once, under `model`, and its
per-turn counts (`turnsWithoutCost`, `turnsWithIncompleteTokens`) and
its own gaps (`missing`, `unknown`) land there with it. A share adds
its amounts to its model's group, and each token field or cost it did
not report to that group's `missing` or `unknown`. Totals stay the
turn's own numbers, so a share cannot change them.
Without `byModel`, the whole turn lands on one model.
Events after `now` are ignored. A completion with no usage counts as
unknown, not zero. A frame with no countable total increments
`turnsWithIncompleteTokens`. When `total` is null and both `input`
and `output` are present, the summed total is `input + output`.
Sessions whose history cannot be read are counted in
`sessionsUnreadable`. The vendors' own history files are not read.
A completed `session.compacted` can contribute its summarizer's tokens
and recorded vendor cost without adding a turn or affecting context.
An interrupted or failed summary leaves no such entry for this view.

## Parameters

### input

#### manager

`HistoryManager`

#### now

`number`

#### providers

readonly `Pick`\<[`ProviderEntry`](../../hyperdrive-providers/type-aliases/ProviderEntry.md), `"id"` \| `"parseModelId"`\>[]

#### since

`number`

## Returns

`Promise`\<[`UsageSummary`](../type-aliases/UsageSummary.md)\>
