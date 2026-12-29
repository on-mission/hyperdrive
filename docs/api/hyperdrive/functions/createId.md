[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / createId

# Function: createId()

> **createId**(): `string`

A time-ordered id. Within one process every id sorts after the ids made
before it: the time part never repeats or goes back, even when the wall
clock does. Ids from different processes are not ordered against each
other; a session log's line order is what orders its entries.

## Returns

`string`
