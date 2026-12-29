[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ProviderStatus

# Variable: ProviderStatus

> **ProviderStatus**: `object`

## Type Declaration

### isInstalled

> **isInstalled**: (`status`) => `status is InstalledStatus`

#### Parameters

##### status

\{ `status`: `"not-installed"`; \} \| \{ `reason`: `"signed-out"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `method`: `string`; `reason`: `"unsupported-sign-in"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \} \| \{ `host`: \{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \}; `status`: `"unsupported-host"`; `supported`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; \}

###### Type Literal

\{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \}

###### account?

`string`

The vendor's name for the signed-in account when it is not an email, such
as a username. Absent when the vendor reports none; a vendor that reports
an email fills `email` instead.

###### email

`string` \| `null` = `...`

###### plan

`string` \| `null` = `...`

###### status

`"ready"` = `...`

###### version?

`string` = `...`

***

###### Type Literal

\{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \}

###### account?

`string`

The vendor's name for the signed-in account when it is not an email, such
as a username. Absent when the vendor reports none; a vendor that reports
an email fills `email` instead.

###### email

`string` \| `null` = `...`

###### issues

readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\] = `...`

###### plan

`string` \| `null` = `...`

###### status

`"needs-update"` = `...`

###### version?

`string` = `...`

#### Returns

`status is InstalledStatus`

### isSignedIn

> **isSignedIn**: (`status`) => `status is SignedInStatus`

#### Parameters

##### status

\{ `status`: `"not-installed"`; \} \| \{ `reason`: `"signed-out"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `method`: `string`; `reason`: `"unsupported-sign-in"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \} \| \{ `host`: \{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \}; `status`: `"unsupported-host"`; `supported`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; \}

###### Type Literal

\{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \}

###### account?

`string`

The vendor's name for the signed-in account when it is not an email, such
as a username. Absent when the vendor reports none; a vendor that reports
an email fills `email` instead.

###### email

`string` \| `null` = `...`

###### plan

`string` \| `null` = `...`

###### status

`"ready"` = `...`

###### version?

`string` = `...`

***

###### Type Literal

\{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \}

###### account?

`string`

The vendor's name for the signed-in account when it is not an email, such
as a username. Absent when the vendor reports none; a vendor that reports
an email fills `email` instead.

###### email

`string` \| `null` = `...`

###### issues

readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\] = `...`

###### plan

`string` \| `null` = `...`

###### status

`"needs-update"` = `...`

###### version?

`string` = `...`

#### Returns

`status is SignedInStatus`
