[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / readProviderLimits

# Function: readProviderLimits()

> **readProviderLimits**(`provider`, `signal`): `Promise`\<\{ `credits`: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`; `plan`: `string` \| `null`; `raw`: `JsonValue`; `windows`: `object`[]; \} \| `null`\>

Reads a provider's plan limits without a session manager. Null means it
reports none.

## Parameters

### provider

[`AnyProvider`](../type-aliases/AnyProvider.md)

### signal

`AbortSignal`

## Returns

`Promise`\<\{ `credits`: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`; `plan`: `string` \| `null`; `raw`: `JsonValue`; `windows`: `object`[]; \} \| `null`\>
