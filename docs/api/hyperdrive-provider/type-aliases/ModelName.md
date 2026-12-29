[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ModelName

# Type Alias: ModelName\<V\>

> **ModelName**\<`V`\> = `object`

What a provider's mapping reads from one vendor model id. `model` is
the catalogue model it belongs to. `variant` is the choice it is, when
the vendor lists a model's variants as separate models
(`gemini-4-carbon-high` is `effort: high` of `gemini-4-carbon`).

## Type Parameters

### V

`V` *extends* [`ModelVariant`](ModelVariant.md) = `never`

## Properties

### family

> **family**: `string` \| `null`

***

### maker

> **maker**: `string`

***

### model

> **model**: `string`

***

### variant

> **variant**: `V` \| `null`

***

### version

> **version**: `string` \| `null`
