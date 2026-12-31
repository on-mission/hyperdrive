[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / FailureData

# Type Alias: FailureData

> **FailureData** = `object`

A failure's fields. `raw` is the harness's original error.

## Properties

### capability?

> `optional` **capability?**: [`FailureCapability`](FailureCapability.md)

***

### delivery?

> `optional` **delivery?**: `"unknown"`

Hyper cannot say whether the message arrived. Do not send it as a new message; repeating with the same command id never delivers it twice.

***

### host?

> `optional` **host?**: `object`

#### arch

> **arch**: `string`

#### platform

> **platform**: `string`

***

### kind

> **kind**: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"` = `failureKindSchema`

***

### limit?

> `optional` **limit?**: `string`

The harness's own name for the limit that refused the turn: the same
string as that window's `name` in `limits` events and `planLimits()`.
Absent when the harness named none.

***

### message

> **message**: `string`

***

### model?

> `optional` **model?**: `string`

***

### provider?

> `optional` **provider?**: `string`

***

### raw?

> `optional` **raw?**: `JsonValue`

***

### refusal?

> `optional` **refusal?**: `"already-on-provider"` \| `"command-id-conflict"` \| `"restart-required"` \| `"stale-handoff"` \| `"fork-index-not-ready"` \| `"turn-running"`

***

### resetsAt?

> `optional` **resetsAt?**: `number` \| `null`

When the harness says this limit resets. Null: the harness did not say.

***

### sessionId?

> `optional` **sessionId?**: `string`

***

### turnId?

> `optional` **turnId?**: `string`

***

### vendorCode?

> `optional` **vendorCode?**: `string` \| `number` \| `null`
