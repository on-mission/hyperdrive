[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Option

# Type Alias: Option

> **Option** = \{ `apply`: \{ `scope`: `"server"` \| `"session"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `choices`: `object`[]; `default?`: `string`; `description?`: `string`; `id`: `string`; `kind`: `"select"`; `label`: `string`; `role?`: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`; \} \| \{ `apply`: \{ `scope`: `"server"` \| `"session"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `default`: `boolean`; `description?`: `string`; `id`: `string`; `kind`: `"boolean"`; `label`: `string`; `role?`: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`; `unavailable?`: \{ `reason`: `string`; \}; \}

One setting a model offers.

## Union Members

### Type Literal

\{ `apply`: \{ `scope`: `"server"` \| `"session"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `choices`: `object`[]; `default?`: `string`; `description?`: `string`; `id`: `string`; `kind`: `"select"`; `label`: `string`; `role?`: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`; \}

#### apply

> **apply**: `object` = `applySchema`

##### apply.scope

> **scope**: `"server"` \| `"session"` = `scopeSchema`

##### apply.unset

> **unset**: `"omit"` \| `"send-default"` = `unsetSchema`

##### apply.when

> **when**: `"start"` \| `"anytime"` = `whenSchema`

#### choices

> **choices**: `object`[]

#### default?

> `optional` **default?**: `string`

The choice a start uses when none is given. With `unset: 'send-default'`
Hyper sends it, so it can be a starting choice the vendor did not name:
an Antigravity effort is the vendor's own only on the model marked
`vendorDefault`.

#### description?

> `optional` **description?**: `string`

#### id

> **id**: `string`

#### kind

> **kind**: `"select"`

#### label

> **label**: `string`

#### role?

> `optional` **role?**: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`

***

### Type Literal

\{ `apply`: \{ `scope`: `"server"` \| `"session"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `default`: `boolean`; `description?`: `string`; `id`: `string`; `kind`: `"boolean"`; `label`: `string`; `role?`: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`; `unavailable?`: \{ `reason`: `string`; \}; \}
