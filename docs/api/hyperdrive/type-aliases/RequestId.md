[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / RequestId

# Type Alias: RequestId

> **RequestId** = `string` & `object`

Identity of something the agent asked us for (approval, question, tool
call), stable across bundle versions: the vendor's own request id
(TYPED: JSON-RPC 1 and "1" differ, and replies must echo the exact type),
the connection, and where it was first seen. The effect ledger is keyed
by this, never by a display key (D25).
SDK workers: the SDK doesn't expose the CLI's control-request id to hook
or MCP handlers, so the worker mints ONE id per pending callback, once,
and puts it on every frame about that callback. That id survives replay
and is distinct from the tool's own call id (r4, Claude lane r3).

## Type Declaration

### \_\_brand

> `readonly` **\_\_brand**: `"RequestId"`
