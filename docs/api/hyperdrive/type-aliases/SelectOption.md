[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SelectOption

# Type Alias: SelectOption

> **SelectOption** = `object`

An option with a fixed list of choices.

## Properties

### apply

> **apply**: `object` = `applySchema`

#### scope

> **scope**: `"session"` \| `"server"` = `scopeSchema`

#### unset

> **unset**: `"omit"` \| `"send-default"` = `unsetSchema`

#### when

> **when**: `"start"` \| `"anytime"` = `whenSchema`

***

### choices

> **choices**: `object`[]

#### contextWindow?

> `optional` **contextWindow?**: \{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null`

#### description?

> `optional` **description?**: `string`

#### id

> **id**: `string`

#### label

> **label**: `string`

#### suspends?

> `optional` **suspends?**: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`

#### unavailable?

> `optional` **unavailable?**: `object`

##### unavailable.reason

> **reason**: `string`

#### vendorId?

> `optional` **vendorId?**: `string`

The exact vendor model this choice runs, when the vendor lists the
model's variants as separate models. Details about it, such as its
context window, sit beside it. A consumer never needs it: the
provider's mapping builds it from the model and settings.

***

### default?

> `optional` **default?**: `string`

***

### description?

> `optional` **description?**: `string`

***

### id

> **id**: `string`

***

### kind

> **kind**: `"select"`

***

### label

> **label**: `string`

***

### role?

> `optional` **role?**: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`
