[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ProviderAccount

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

> **limits**: ((`signal`) => `Promise`\<[`LimitsEvidence`](LimitsEvidence.md)\>) \| `null`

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

> **signIn**: \{ `cancel`: () => `Promise`\<`void`\>; `start`: (`options`) => `Promise`\<[`SignIn`](../../hyperdrive/type-aliases/SignIn.md)\>; `submit?`: (`inputs`) => `Promise`\<`void`\>; \} \| `null`

#### Union Members

##### Type Literal

\{ `cancel`: () => `Promise`\<`void`\>; `start`: (`options`) => `Promise`\<[`SignIn`](../../hyperdrive/type-aliases/SignIn.md)\>; `submit?`: (`inputs`) => `Promise`\<`void`\>; \}

##### cancel

> **cancel**: () => `Promise`\<`void`\>

###### Returns

`Promise`\<`void`\>

##### start

> **start**: (`options`) => `Promise`\<[`SignIn`](../../hyperdrive/type-aliases/SignIn.md)\>

###### Parameters

###### options

[`SignInRequest`](../../hyperdrive/type-aliases/SignInRequest.md) & `object`

###### Returns

`Promise`\<[`SignIn`](../../hyperdrive/type-aliases/SignIn.md)\>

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
