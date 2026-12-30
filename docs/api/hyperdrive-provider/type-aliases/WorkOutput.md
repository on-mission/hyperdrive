[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / WorkOutput

# Type Alias: WorkOutput

> **WorkOutput** = `object`

A task's output, as the harness gives it.

## Properties

### output

> `readonly` **output**: `string`

***

### totalBytes?

> `readonly` `optional` **totalBytes?**: `number`

The whole output's size in bytes, when the harness says.

***

### truncated?

> `readonly` `optional` **truncated?**: `boolean`

True when the harness says it sent only part of it.
