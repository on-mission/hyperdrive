[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / HistoryVersion

# Type Alias: HistoryVersion

> **HistoryVersion** = `string` & `object`

An opaque token for a session's history as a read saw it. It changes with
every change to what a read returns: appends, rewrites, replacements and
store migrations. Compare two for equality only.

## Type Declaration

### \_\_brand

> `readonly` **\_\_brand**: `"HistoryVersion"`
