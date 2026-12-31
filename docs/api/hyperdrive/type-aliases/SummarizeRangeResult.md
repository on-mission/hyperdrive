[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SummarizeRangeResult

# Type Alias: SummarizeRangeResult

> **SummarizeRangeResult** = \{ `text`: `string`; \} \| \{ `failure`: \{ `capability?`: [`FailureCapability`](FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"restart-required"` \| `"stale-handoff"` \| `"fork-index-not-ready"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `reason`: `string`; `text`: `null`; \}

The summary, or why there is none.
