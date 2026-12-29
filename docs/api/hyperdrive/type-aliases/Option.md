[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Option

# Type Alias: Option

> **Option** = \{ `apply`: \{ `scope`: `"server"` \| `"session"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `choices`: `object`[]; `default?`: `string`; `description?`: `string`; `id`: `string`; `kind`: `"select"`; `label`: `string`; `role?`: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`; \} \| \{ `apply`: \{ `scope`: `"server"` \| `"session"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `default`: `boolean`; `description?`: `string`; `id`: `string`; `kind`: `"boolean"`; `label`: `string`; `role?`: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`; `unavailable?`: \{ `reason`: `string`; \}; \}

One setting a model offers.
