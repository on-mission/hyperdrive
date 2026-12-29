[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / AgentSetup

# Interface: AgentSetup

A provider's install steps.

## Methods

### cancelInstall()?

> `optional` **cancelInstall**(`input`): `Promise`\<`void`\>

Cancel a requested install.

#### Parameters

##### input

###### runId

`string`

#### Returns

`Promise`\<`void`\>

***

### install()?

> `optional` **install**(`options?`): `Promise`\<[`InstallStart`](../type-aliases/InstallStart.md)\>

Install the harness when the consumer requests it.

#### Parameters

##### options?

###### signal?

`AbortSignal`

#### Returns

`Promise`\<[`InstallStart`](../type-aliases/InstallStart.md)\>

***

### read()

> **read**(`signal`): \{ `docsUrl`: `string`; `install`: \{ `executable`: `string`; `hosts`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; `methods`: `Partial`\<`Record`\<`"macos"` \| `"linux"` \| `"windows"`, \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}\>\>; `notOffered?`: `string`; `supported`: `string`; \}; `notes?`: `string`[]; `offer`: \{ `method`: \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}; `offered`: `true`; `platform`: `"macos"` \| `"linux"` \| `"windows"`; \} \| \{ `offered`: `false`; `reason`: `string`; \}; `signIn`: \{ `defaultLane`: `string`; `lanes`: `object`[]; \}; \} \| `Promise`\<\{ `docsUrl`: `string`; `install`: \{ `executable`: `string`; `hosts`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; `methods`: `Partial`\<`Record`\<`"macos"` \| `"linux"` \| `"windows"`, \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}\>\>; `notOffered?`: `string`; `supported`: `string`; \}; `notes?`: `string`[]; `offer`: \{ `method`: \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}; `offered`: `true`; `platform`: `"macos"` \| `"linux"` \| `"windows"`; \} \| \{ `offered`: `false`; `reason`: `string`; \}; `signIn`: \{ `defaultLane`: `string`; `lanes`: `object`[]; \}; \}\>

Read the install offer without installing the harness.

#### Parameters

##### signal

`AbortSignal`

#### Returns

\{ `docsUrl`: `string`; `install`: \{ `executable`: `string`; `hosts`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; `methods`: `Partial`\<`Record`\<`"macos"` \| `"linux"` \| `"windows"`, \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}\>\>; `notOffered?`: `string`; `supported`: `string`; \}; `notes?`: `string`[]; `offer`: \{ `method`: \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}; `offered`: `true`; `platform`: `"macos"` \| `"linux"` \| `"windows"`; \} \| \{ `offered`: `false`; `reason`: `string`; \}; `signIn`: \{ `defaultLane`: `string`; `lanes`: `object`[]; \}; \} \| `Promise`\<\{ `docsUrl`: `string`; `install`: \{ `executable`: `string`; `hosts`: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]; `methods`: `Partial`\<`Record`\<`"macos"` \| `"linux"` \| `"windows"`, \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}\>\>; `notOffered?`: `string`; `supported`: `string`; \}; `notes?`: `string`[]; `offer`: \{ `method`: \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}; `offered`: `true`; `platform`: `"macos"` \| `"linux"` \| `"windows"`; \} \| \{ `offered`: `false`; `reason`: `string`; \}; `signIn`: \{ `defaultLane`: `string`; `lanes`: `object`[]; \}; \}\>
