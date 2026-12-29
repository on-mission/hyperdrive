[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-providers](../README.md) / checkForUpdate

# Function: checkForUpdate()

> **checkForUpdate**\<`Method`\>(`provider`, `signal`): `Promise`\<[`ProviderUpdate`](../../hyperdrive/type-aliases/ProviderUpdate.md) \| `null`\>

Check without installing; null means that the provider cannot report.

## Type Parameters

### Method

`Method` *extends* `string`

## Parameters

### provider

#### account

[`ProviderAccount`](../../hyperdrive-provider/type-aliases/ProviderAccount.md)\<`Method`\>

### signal

`AbortSignal`

## Returns

`Promise`\<[`ProviderUpdate`](../../hyperdrive/type-aliases/ProviderUpdate.md) \| `null`\>
