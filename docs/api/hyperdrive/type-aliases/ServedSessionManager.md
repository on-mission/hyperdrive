[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ServedSessionManager

# Type Alias: ServedSessionManager

> **ServedSessionManager** = `Omit`\<[`SessionManager`](SessionManager.md), `"detach"` \| `"startSignIn"` \| `"close"` \| `"dataDirectory"`\> & `object`

A session manager reached from another process.

## Type Declaration

### startSignIn()

> **startSignIn**(`input`): `Promise`\<\{ `code?`: `string`; `next?`: `"open-link"` \| `"show-code"`; `url`: `string`; \} \| \{ `code?`: `undefined`; `next`: `"in-browser"`; `url?`: `string`; \}\>

#### Parameters

##### input

[`SignInRequest`](../../referenced-types/type-aliases/SignInRequest.md) & `object`

#### Returns

`Promise`\<\{ `code?`: `string`; `next?`: `"open-link"` \| `"show-code"`; `url`: `string`; \} \| \{ `code?`: `undefined`; `next`: `"in-browser"`; `url?`: `string`; \}\>
