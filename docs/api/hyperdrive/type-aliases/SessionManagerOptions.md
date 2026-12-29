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

Read the environment from the user's login shell, for an app that was
not started from a terminal.

***

### nodeBinary?

> `optional` **nodeBinary?**: `string`

The Node that runs workers and relays. Default: this process's executable when it is Node; throws under Electron, Bun or Deno.

***

### onStoreMigration?

> `optional` **onStoreMigration?**: (`progress`) => `void`

Called while the session stores this build must bring up to date are
migrated at open: first `{ done: 0, total }`, then after each store.

#### Parameters

##### progress

[`StoreMigrationProgress`](StoreMigrationProgress.md)

#### Returns

`void`

***

### providers

> **providers**: readonly [`AnyProvider`](AnyProvider.md)[]

The providers sessions can use, built in or your own.

***

### report?

> `optional` **report?**: (`diagnostic`) => `void`

Receives messages about Hyper's own work. Default: written to stderr.

#### Parameters

##### diagnostic

[`Diagnostic`](Diagnostic.md)

#### Returns

`void`
