[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ProviderStatus

# Type Alias: ProviderStatus

> **ProviderStatus** = \{ `status`: `"not-installed"`; \} \| \{ `reason`: `"signed-out"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `method`: `string`; `reason`: `"unsupported-sign-in"`; `status`: `"not-signed-in"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \} \| \{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \} \| \{ `host`: \{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \}; `status`: `"unsupported-host"`; `supported`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; \}

Whether a provider is installed and signed in.

## Union Members

### Type Literal

\{ `status`: `"not-installed"`; \}

***

### Type Literal

\{ `reason`: `"signed-out"`; `status`: `"not-signed-in"`; `version?`: `string`; \}

***

### Type Literal

\{ `method`: `string`; `reason`: `"unsupported-sign-in"`; `status`: `"not-signed-in"`; `version?`: `string`; \}

***

### Type Literal

\{ `account?`: `string`; `email`: `string` \| `null`; `plan`: `string` \| `null`; `status`: `"ready"`; `version?`: `string`; \}

#### account?

> `optional` **account?**: `string`

The vendor's name for the signed-in account when it is not an email, such
as a username. Absent when the vendor reports none; a vendor that reports
an email fills `email` instead.

#### email

> **email**: `string` \| `null`

#### plan

> **plan**: `string` \| `null`

#### status

> **status**: `"ready"`

#### version?

> `optional` **version?**: `string`

***

### Type Literal

\{ `account?`: `string`; `email`: `string` \| `null`; `issues`: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]; `plan`: `string` \| `null`; `status`: `"needs-update"`; `version?`: `string`; \}

#### account?

> `optional` **account?**: `string`

The vendor's name for the signed-in account when it is not an email, such
as a username. Absent when the vendor reports none; a vendor that reports
an email fills `email` instead.

#### email

> **email**: `string` \| `null`

#### issues

> **issues**: readonly \[\{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}, \{ `component`: `string`; `currentVersion`: `string` \| `null`; `feature`: `string`; `requiredVersion`: `string`; \}\]

#### plan

> **plan**: `string` \| `null`

#### status

> **status**: `"needs-update"`

#### version?

> `optional` **version?**: `string`

***

### Type Literal

\{ `host`: \{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \}; `status`: `"unsupported-host"`; `supported`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; \}
