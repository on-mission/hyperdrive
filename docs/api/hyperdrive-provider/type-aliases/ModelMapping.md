[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ModelMapping

# Type Alias: ModelMapping\<V\>

> **ModelMapping**\<`V`\> = `object`

Each provider's one way to map model ids, used both ways. Nothing else
in a provider parses or builds a vendor model id. `parse` never fails:
an id it can't read is its own model, with null family and version.
`vendorId` is the exact model to send for a selection; it needs no
catalogue, so a resumed session builds the same id it started with.

## Type Parameters

### V

`V` *extends* [`ModelVariant`](ModelVariant.md) = `never`

## Properties

### parse

> **parse**: (`vendorId`) => [`ModelName`](ModelName.md)\<`V`\>

#### Parameters

##### vendorId

`string`

#### Returns

[`ModelName`](ModelName.md)\<`V`\>

***

### vendorId

> **vendorId**: (`selection`) => `string`

#### Parameters

##### selection

[`ResolvedSelection`](../../hyperdrive/type-aliases/ResolvedSelection.md)

#### Returns

`string`
