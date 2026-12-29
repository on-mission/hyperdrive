[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / GoalSupport

# Type Alias: GoalSupport

> **GoalSupport** = `false` \| \{ `acrossTurns`: `boolean`; `pause`: `boolean`; `setStartsTurn`: `boolean`; `state`: `boolean`; `tokenBudget`: `boolean`; \}

`setStartsTurn`: setting a goal is a typed command, a turn of its own,
and the work happens in it. `acrossTurns`: while a goal is active the
harness starts turns by itself (recorded as `startedBy: vendor`).
`state`: the provider reports `goal.updated` and `goal.cleared`, and
`getSession().goal` reads them back. `pause`: `pauseGoal()` and
`resumeGoal()`. `tokenBudget`: `setGoal()` takes one.
