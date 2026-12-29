[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Choice

# Type Alias: Choice

> **Choice** = `object`

One value of a select option.

## Properties

### contextWindow?

> `optional` **contextWindow?**: \{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null`

***

### description?

> `optional` **description?**: `string`

***

### id

> **id**: `string`

***

### label

> **label**: `string`

***

### suspends?

> `optional` **suspends?**: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`

***

### unavailable?

> `optional` **unavailable?**: `object`

#### reason

> **reason**: `string`

***

### vendorId?

> `optional` **vendorId?**: `string`

The exact vendor model this choice runs, when the vendor lists the
model's variants as separate models. Details about it, such as its
context window, sit beside it. A consumer never needs it: the
provider's mapping builds it from the model and settings.
