[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [referenced-types](../README.md) / BuiltInProvider

# Type Alias: BuiltInProvider\<State, Body, Method\>

> **BuiltInProvider**\<`State`, `Body`, `Method`\> = [`Provider`](../../hyperdrive/interfaces/Provider.md)\<`State`, `Body`, `Method`\> & `object`

## Type Parameters

### State

`State` = `unknown`

### Body

`Body` *extends* [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md) = [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

### Method

`Method` *extends* `string` = `string`

## Type Declaration

### account

> `readonly` **account**: [`ProviderAccount`](../../hyperdrive/type-aliases/ProviderAccount.md)\<`Method`\>

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

### models

> `readonly` **models**: [`ProviderModels`](../../hyperdrive/type-aliases/ProviderModels.md) & `object`

#### Type Declaration

##### parseModelId?

> `optional` **parseModelId?**: [`ModelMapping`](ModelMapping.md)\<`ModelVariant`\>\[`"parse"`\]

### setup

> `readonly` **setup**: `Required`\<[`AgentSetup`](../../hyperdrive/interfaces/AgentSetup.md)\>
