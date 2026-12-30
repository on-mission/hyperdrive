[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / UnreadableSession

# Type Alias: UnreadableSession

> **UnreadableSession** = `UnreadableSessionFields` & `{ [K in Exclude<keyof SessionView, keyof UnreadableSessionFields>]?: never }`

A session whose store could not be opened.
