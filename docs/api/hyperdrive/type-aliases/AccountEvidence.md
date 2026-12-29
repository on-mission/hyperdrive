[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / AccountEvidence

# Type Alias: AccountEvidence\<Method\>

> **AccountEvidence**\<`Method`\> = \{ `kind`: `"missing"`; \} \| \{ `issues?`: readonly \[[`VersionIssue`](../../referenced-types/type-aliases/VersionIssue.md), `...VersionIssue[]`\]; `kind`: `"installed"`; `signIn`: \{ `kind`: `"signed-out"`; \} \| \{ `account`: \{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; \}; `kind`: `"signed-in"`; `method`: `Method` \| `null`; \}; `version?`: `string`; \}

Vendor account facts. A null method means the vendor did not name a known kind.

## Type Parameters

### Method

`Method` *extends* `string`
