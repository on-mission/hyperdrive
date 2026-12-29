[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / InstallEvent

# Type Alias: InstallEvent

> **InstallEvent** = \{ `output`: `string`[]; `startedAt`: `number`; `type`: `"snapshot"`; \} \| \{ `stream`: `"stderr"` \| `"stdout"`; `text`: `string`; `type`: `"output"`; \} \| \{ `type`: `"checking"`; \}

Progress of an install.
