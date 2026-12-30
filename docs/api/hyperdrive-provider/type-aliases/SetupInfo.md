[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / SetupInfo

# Type Alias: SetupInfo

> **SetupInfo** = `object`

How to install a harness and sign in to it.

## Properties

### docsUrl

> **docsUrl**: `string`

***

### install

> **install**: `object`

#### executable

> **executable**: `string`

#### hosts

> **hosts**: (\{ `arch`: `"arm64"` \| `"x64"`; `libc`: `"glibc"` \| `"musl"`; `os`: `"linux"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"macos"`; \} \| \{ `arch`: `"arm64"` \| `"x64"`; `os`: `"windows"`; \})[]

The hosts this provider runs on: normally what the vendor ships for.
A host the vendor ships but this provider can't run on yet is left out.

#### methods

> **methods**: `Partial`\<`Record`\<`"windows"` \| `"macos"` \| `"linux"`, \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}\>\>

#### notOffered?

> `optional` **notOffered?**: `string`

#### supported

> **supported**: `string`

***

### notes?

> `optional` **notes?**: `string`[]

***

### offer?

> `optional` **offer?**: \{ `method`: \{ `changes`: `string`[]; `command`: `string`; `env?`: `Record`\<`string`, `string`\>; `kind?`: `"shell"` \| `"in-process"`; `rerunsUpgrade`: `boolean`; `source`: `string`; \}; `offered`: `true`; `platform`: `"windows"` \| `"macos"` \| `"linux"`; \} \| \{ `offered`: `false`; `reason`: `string`; \}

***

### signIn

> **signIn**: `object`

#### defaultLane

> **defaultLane**: `string`

#### lanes

> **lanes**: `object`[]
