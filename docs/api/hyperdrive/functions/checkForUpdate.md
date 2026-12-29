[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / checkForUpdate

# Function: checkForUpdate()

> **checkForUpdate**\<`Method`\>(`provider`, `signal`): `Promise`\<[`ProviderUpdate`](../type-aliases/ProviderUpdate.md) \| `null`\>

Check without installing; null means that the provider cannot report.

## Type Parameters

### Method

`Method` *extends* `string`

## Parameters

### provider

#### account

[`ProviderAccount`](../type-aliases/ProviderAccount.md)\<`Method`\>

### signal

`AbortSignal`

## Returns

`Promise`\<[`ProviderUpdate`](../type-aliases/ProviderUpdate.md) \| `null`\>
