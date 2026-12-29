[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / InstallResult

# Type Alias: InstallResult

> **InstallResult** = \{ `outcome`: `"installed"`; \} \| \{ `exitCode`: `number`; `outcome`: `"failed"`; `reason`: `"exit"`; `tail`: `string`[]; \} \| \{ `exitCode`: `0`; `outcome`: `"failed"`; `reason`: `"not-found-after"`; `tail`: `string`[]; \} \| \{ `outcome`: `"failed"`; `reason`: `"timeout"`; `tail?`: `string`[]; \} \| \{ `outcome`: `"failed"`; `reason`: `"spawn"`; `tail?`: `string`[]; \} \| \{ `message`: `string`; `outcome`: `"failed"`; `reason`: `"stop-failed"`; \} \| \{ `message`: `string`; `outcome`: `"failed"`; `reason`: `"status-check"`; \} \| \{ `outcome`: `"cancelled"`; \}

How an install ended.
