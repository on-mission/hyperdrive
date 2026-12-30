[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-providers](../README.md) / readProviderStatus

# Function: readProviderStatus()

> **readProviderStatus**\<`Method`\>(`provider`, `signal`): `Promise`\<\{ `status`: `"not-installed"`; \} \| \{ `reason`: `"signed-out"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `method`: `string`; `reason`: `"unsupported-sign-in"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \} \| \{ `host`: \{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \}; `status`: `"unsupported-host"`; `supported`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; \}\>

Read provider evidence and translate it to the common status. A provider
that does not run on this host reports so without being asked anything.

## Type Parameters

### Method

`Method` *extends* `string`

## Parameters

### provider

#### account

[`ProviderAccount`](../../hyperdrive-provider/type-aliases/ProviderAccount.md)\<`Method`\>

#### id

`string`

#### setup?

[`ProviderSetup`](../../hyperdrive-provider/interfaces/ProviderSetup.md)

### signal

`AbortSignal`

## Returns

`Promise`\<\{ `status`: `"not-installed"`; \} \| \{ `reason`: `"signed-out"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `method`: `string`; `reason`: `"unsupported-sign-in"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \} \| \{ `host`: \{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \}; `status`: `"unsupported-host"`; `supported`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; \}\>
