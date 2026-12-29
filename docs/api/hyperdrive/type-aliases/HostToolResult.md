[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / HostToolResult

# Type Alias: HostToolResult

> **HostToolResult** = \{ `error?`: `never`; `images?`: readonly [`ImageInput`](ImageInput.md)[]; `text`: `string`; \} \| \{ `error`: `string`; `images?`: `never`; `text?`: `never`; \}

What a host tool returns. `images` reach the harness after the text, as
images, in order: each a `path` (read when the tool returns) or base64
`data`, as `send()` takes them.
