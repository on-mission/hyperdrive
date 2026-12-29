[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [referenced-types](../README.md) / SwitchSessionInput

# Type Alias: SwitchSessionInput

> **SwitchSessionInput** = `Omit`\<`CommandRequestData`\[`"switch"`\], `"options"`\> & `object`

What a switch is asked to do. Everything but the ids is what its logged
intent records, so a field the log does not keep cannot be added here.

## Type Declaration

### commandId?

> `optional` **commandId?**: `string`

Optional, as on `send`. A repeat with the same id and the same
input returns the first result. Without one, the call is not journaled
and cannot be retried.

### sessionId

> **sessionId**: `string`
