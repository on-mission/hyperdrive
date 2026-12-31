[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ActiveFrom

# Type Alias: ActiveFrom

> **ActiveFrom** = `"unknown"` \| \{ `entryId`: `string`; `evidence`: \{ `entryId`: `string`; `type`: `"compaction"`; \}; `seq`: `number`; `turn?`: `string` & `$brand`\<`"TurnId"`\>; \}

Where the active conversation begins: what the harness still has in
context, from the turn it last compacted in. `entryId` is the message that
turn answers, or its `turn.started`. Every entry from there on has a higher
`seq` than this one, so it is a cursor for `after` and `before`. `turn` is
absent when the session has turns from before this was kept. `evidence`
names the `compaction.finished` that says so. `unknown`: no compaction the
harness confirmed is known, and the whole conversation may be active.
