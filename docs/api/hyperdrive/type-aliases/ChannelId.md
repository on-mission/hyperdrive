[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ChannelId

# Type Alias: ChannelId

> **ChannelId** = `string` & `object`

A configured channel: `stdio`, or a socket name such as `tools`.
A socket can have several connections over time (an MCP client may
reconnect), so bytes on a socket also carry a ConnectionId (r3, D36).

## Type Declaration

### \_\_brand

> `readonly` **\_\_brand**: `"ChannelId"`
