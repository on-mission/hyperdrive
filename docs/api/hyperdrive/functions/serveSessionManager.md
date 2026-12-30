[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / serveSessionManager

# Function: serveSessionManager()

> **serveSessionManager**(`manager`, `options?`): `Promise`\<[`ServedManager`](../../referenced-types/type-aliases/ServedManager.md)\>

Serves a session manager to other processes on this machine.

## Parameters

### manager

[`SessionManager`](../type-aliases/SessionManager.md)

### options?

#### report?

`Report`

Told of a request that failed for a reason its caller can't act on.
Without it, nothing is said: Hyper never prints.

## Returns

`Promise`\<[`ServedManager`](../../referenced-types/type-aliases/ServedManager.md)\>
