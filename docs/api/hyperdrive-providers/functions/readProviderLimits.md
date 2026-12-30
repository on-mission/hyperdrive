[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-providers](../README.md) / readProviderLimits

# Function: readProviderLimits()

> **readProviderLimits**\<`Method`\>(`provider`, `signal`): `Promise`\<\{ `credits`: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`; `plan`: `string` \| `null`; `raw`: `JsonValue`; `windows`: `object`[]; \} \| `null`\>

The plan's limits, read now; null means there are none to report.

## Type Parameters

### Method

`Method` *extends* `string`

## Parameters

### provider

#### account

[`ProviderAccount`](../../hyperdrive-provider/type-aliases/ProviderAccount.md)\<`Method`\>

#### id

`string`

### signal

`AbortSignal`

## Returns

`Promise`\<\{ `credits`: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`; `plan`: `string` \| `null`; `raw`: `JsonValue`; `windows`: `object`[]; \} \| `null`\>
