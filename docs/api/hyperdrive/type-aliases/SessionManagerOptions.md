[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SessionManagerOptions

# Type Alias: SessionManagerOptions\<Tools\>

> **SessionManagerOptions**\<`Tools`\> = `object`

What `createSessionManager()` takes.

## Type Parameters

### Tools

`Tools` *extends* readonly [`HostTool`](HostTool.md)[]

## Properties

### dataDirectory

> **dataDirectory**: `string`

Where sessions and their history are saved.

***

### hostTools?

> `optional` **hostTools?**: [`HostTools`](HostTools.md)\<`Tools`\>

The app's own tools. Each follows the harness's permissions unless its
declaration says `permission: 'allow'`; see `HostTool.permission`.

***

### keeperBinary?

> `optional` **keeperBinary?**: `string`

The Keeper executable. Default: the one in @on-mission/hyperdrive-keeper-<platform>-<arch>; throws not-installed when that is not installed.

***

### loginShellEnvironment?

> `optional` **loginShellEnvironment?**: `boolean`

Read the environment of the person's login shell and merge it into this
process's. For an app started from a desktop, which doesn't get what the
shell's profile sets.

***

### nodeBinary?

> `optional` **nodeBinary?**: `string`

The Node that runs workers and relays. Default: this process's executable when it is Node; throws under Electron, Bun or Deno.

***

### onCaughtUp?

> `optional` **onCaughtUp?**: (`event`) => `void`

Called once when startup catch-up finishes for a session, including failure or agent exit.

#### Parameters

##### event

###### sessionId

`string`

#### Returns

`void`

***

### onStoreMigration?

> `optional` **onStoreMigration?**: (`progress`) => `void`

Called while the session stores this build must bring up to date are
migrated at open: first with nothing done, then after each store.
`done` and `total` count stores, `doneBytes` and `totalBytes` their size.

#### Parameters

##### progress

[`StoreMigrationProgress`](StoreMigrationProgress.md)

#### Returns

`void`

***

### providers

> **providers**: readonly `Provider`[]

The providers sessions can use, built in or your own.

***

### report?

> `optional` **report?**: (`diagnostic`) => `void`

Told of a problem no call returns, such as a cache that could not be
written. Without it, Hyper says nothing: it never prints to this
process's stdout or stderr.

#### Parameters

##### diagnostic

[`Diagnostic`](Diagnostic.md)

#### Returns

`void`
