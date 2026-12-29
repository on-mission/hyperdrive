[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / TurnIndex

# Variable: TurnIndex

> `const` **TurnIndex**: `TurnIndexMembers`

A session's turns, read from its log: each turn's display id, the
entries that make it up, and its parts (`T2.you`, `T2.agent`,
`T2.tool.1`). `build` reads a whole log; `builder` takes entries as a
stream does; `read` returns the turns as a reader sees them.
