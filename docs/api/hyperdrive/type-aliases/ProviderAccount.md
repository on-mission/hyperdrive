[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ProviderAccount

# Type Alias: ProviderAccount\<Method\>

> **ProviderAccount**\<`Method`\> = `object`

A provider's account operations.

## Type Parameters

### Method

`Method` *extends* `string`

## Properties

### checkForUpdate

> **checkForUpdate**: (`signal`) => `Promise`\<[`UpdateEvidence`](UpdateEvidence.md)\>

#### Parameters

##### signal

`AbortSignal`

#### Returns

`Promise`\<[`UpdateEvidence`](UpdateEvidence.md)\>

***

### limits

> **limits**: ((`signal`) => `Promise`\<[`LimitsEvidence`](../../referenced-types/type-aliases/LimitsEvidence.md)\>) \| `null`

***

### methods

> **methods**: `Record`\<`Method`, `"supported"` \| `"unsupported"`\>

A complete decision for every sign-in method the provider recognizes.

***

### read

> **read**: (`signal`) => `Promise`\<[`AccountEvidence`](AccountEvidence.md)\<`Method`\>\>

#### Parameters

##### signal

`AbortSignal`

#### Returns

`Promise`\<[`AccountEvidence`](AccountEvidence.md)\<`Method`\>\>

***

### signIn

> **signIn**: \{ `cancel`: () => `Promise`\<`void`\>; `start`: (`options`) => `Promise`\<[`SignIn`](SignIn.md)\>; `submit?`: (`inputs`) => `Promise`\<`void`\>; \} \| `null`

#### Union Members

##### Type Literal

\{ `cancel`: () => `Promise`\<`void`\>; `start`: (`options`) => `Promise`\<[`SignIn`](SignIn.md)\>; `submit?`: (`inputs`) => `Promise`\<`void`\>; \}

##### cancel

> **cancel**: () => `Promise`\<`void`\>

###### Returns

`Promise`\<`void`\>

##### start

> **start**: (`options`) => `Promise`\<[`SignIn`](SignIn.md)\>

###### Parameters

###### options

[`SignInRequest`](../../referenced-types/type-aliases/SignInRequest.md) & `object`

###### Returns

`Promise`\<[`SignIn`](SignIn.md)\>

##### submit?

> `optional` **submit?**: (`inputs`) => `Promise`\<`void`\>

Hand the running sign-in what its vendor asks for after the link. Written to the vendor as given; the vendor decides.

###### Parameters

###### inputs

`Record`\<`string`, `string`\>

###### Returns

`Promise`\<`void`\>

***

`null`
