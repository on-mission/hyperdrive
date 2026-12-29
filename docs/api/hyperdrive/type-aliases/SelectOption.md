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

> **scope**: `"server"` \| `"session"` = `scopeSchema`

#### unset

> **unset**: `"omit"` \| `"send-default"` = `unsetSchema`

#### when

> **when**: `"start"` \| `"anytime"` = `whenSchema`

***

### choices

> **choices**: `object`[]

#### contextWindow?

> `optional` **contextWindow?**: \{ `source`: `"vendor"` \| `"hyper"` \| `"estimate"`; `tokens`: `number`; \} \| `null`

#### description?

> `optional` **description?**: `string`

#### id

> **id**: `string`

#### label

> **label**: `string`

#### suspends?

> `optional` **suspends?**: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`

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

The choice a start uses when none is given. With `unset: 'send-default'`
Hyper sends it, so it can be a starting choice the vendor did not name:
an Antigravity effort is the vendor's own only on the model marked
`vendorDefault`.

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

> `optional` **role?**: `"context"` \| `"permission"` \| `"effort"` \| `"interaction"` \| `"speed"`
