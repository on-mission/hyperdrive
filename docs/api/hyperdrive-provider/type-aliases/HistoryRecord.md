[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / HistoryRecord

# Type Alias: HistoryRecord

> **HistoryRecord** = `object`

One request a reader found in a vendor history file.

## Properties

### dedupeKey

> **dedupeKey**: `string` \| `null`

Records with the same key are one request copied more than once, and
count once. Null means the record has no copies to watch for.

***

### model

> **model**: `string`

***

### parentVendorSessionId

> **parentVendorSessionId**: `string` \| `null`

The session that spawned this one as a subagent, when the file says.
A fork is not a parent: it is a new thread of the user's own.

***

### priced

> **priced**: `boolean`

False when the request ran where Hyper's prices do not apply, such as
a model provider other than the vendor's own.

***

### rateModel?

> `optional` **rateModel?**: `string`

Optional pricing-table key when different from `model` (e.g. an effort
or routing variant). Displayed rows still group under `model`.

***

### reportedCostUsd?

> `optional` **reportedCostUsd?**: `number` \| `null`

Optional vendor-reported USD cost for this request. When finite and
nonnegative, Hyper uses this directly instead of estimating from `prices`.

***

### speed

> **speed**: `HistorySpeed` \| `null`

The speed the vendor billed: fast mode costs more. Null when the file
does not record it for this request.

***

### timestampMs

> **timestampMs**: `number`

***

### tokens

> **tokens**: `HistoryTokens`

***

### vendorSessionId

> **vendorSessionId**: `string`

The vendor's session or thread id; empty when the file names none.

***

### vendorSessionIds?

> `optional` **vendorSessionIds?**: readonly `string`[]

Every session id contributing a copy of this request, when merged.
