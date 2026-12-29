[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / BooleanOption

# Type Alias: BooleanOption

> **BooleanOption** = `object`

An on or off option.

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

### default

> **default**: `boolean`

***

### description?

> `optional` **description?**: `string`

***

### id

> **id**: `string`

***

### kind

> **kind**: `"boolean"`

***

### label

> **label**: `string`

***

### role?

> `optional` **role?**: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`

***

### unavailable?

> `optional` **unavailable?**: `object`

#### reason

> **reason**: `string`
