[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-providers](../README.md) / ProviderEntry

# Type Alias: ProviderEntry

> **ProviderEntry** = `object`

A built-in provider and how to create it.

## Properties

### company

> `readonly` **company**: `string`

***

### create

> `readonly` **create**: (`options`) => [`BuiltInProvider`](../../referenced-types/type-aliases/BuiltInProvider.md)

#### Parameters

##### options

[`ProviderOptions`](../../hyperdrive/type-aliases/ProviderOptions.md)

#### Returns

[`BuiltInProvider`](../../referenced-types/type-aliases/BuiltInProvider.md)

***

### displayName

> `readonly` **displayName**: `string`

***

### id

> `readonly` **id**: `string`

***

### parseModelId

> `readonly` **parseModelId**: [`ModelMapping`](../../hyperdrive-provider/type-aliases/ModelMapping.md)\<[`ModelVariant`](../../hyperdrive-provider/type-aliases/ModelVariant.md)\>\[`"parse"`\] \| `undefined`

***

### setup

> `readonly` **setup**: [`ResolvedProviderSetup`](../../hyperdrive/type-aliases/ResolvedProviderSetup.md)

***

### support

> `readonly` **support**: [`ProviderSupport`](../../hyperdrive/type-aliases/ProviderSupport.md)
