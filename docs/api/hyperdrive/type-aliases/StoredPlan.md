[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / StoredPlan

# Type Alias: StoredPlan

> **StoredPlan** = `object` & (\{ `snapshot`: `PlanSnapshot`; `superseded`: `boolean`; \} \| \{ `snapshot`: `null`; `superseded`: `true`; \})

The last snapshot for a plan id, plus the superseded bit. The bit is
not an event field. `cleared` keeps the snapshot and sets the bit. A
snapshot replaces the object and clears the bit.

## Type Declaration

### planId

> **planId**: `string`

### role

> **role**: `PlanRole`

### sessionId

> **sessionId**: `string`
