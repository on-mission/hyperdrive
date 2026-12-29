[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Option

# Type Alias: Option

> **Option** = \{ `apply`: \{ `scope`: `"session"` \| `"server"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `choices`: `object`[]; `default?`: `string`; `description?`: `string`; `id`: `string`; `kind`: `"select"`; `label`: `string`; `role?`: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`; \} \| \{ `apply`: \{ `scope`: `"session"` \| `"server"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `default`: `boolean`; `description?`: `string`; `id`: `string`; `kind`: `"boolean"`; `label`: `string`; `role?`: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`; `unavailable?`: \{ `reason`: `string`; \}; \}

One setting a model offers.
