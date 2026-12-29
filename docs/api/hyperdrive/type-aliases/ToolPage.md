[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ToolPage

# Type Alias: ToolPage

> **ToolPage** = \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}

A page a tool call declared: a resource to read with `readResource()`, or
a web link.
