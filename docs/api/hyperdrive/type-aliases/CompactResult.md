[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / CompactResult

# Type Alias: CompactResult

> **CompactResult** = `object`

How one `compact()` ended.

## Properties

### attemptId

> **attemptId**: `string` \| `null`

The attempt's events, or null when the harness started no compaction.

***

### message

> **message**: `string` \| `null`

The harness's own words on a failure.

***

### outcome

> **outcome**: `"cancelled"` \| `"failed"` \| `"completed"` \| `"interrupted"`

***

### turnId

> **turnId**: `string` \| `null`
