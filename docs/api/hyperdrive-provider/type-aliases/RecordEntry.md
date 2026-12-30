[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / RecordEntry

# Type Alias: RecordEntry

> **RecordEntry** = \{ `bytes`: `Uint8Array`; `connection`: `string`; `dir`: `Direction`; `kind`: `"bytes"`; `opId`: `string` \| `null`; `stamp`: `Stamp`; \} \| \{ `attemptSeq`: `Counter`; `kind`: `"write-outcome"`; `opId`: `string`; `outcome`: `WriteOutcome`; `stamp`: `Stamp`; \} \| \{ `bytes`: `Uint8Array`; `kind`: `"note"`; `opId`: `string`; `stamp`: `Stamp`; \} \| \{ `connection`: `string`; `kind`: `"connection-opened"`; `stamp`: `Stamp`; \} \| \{ `connection`: `string`; `kind`: `"connection-closed"`; `stamp`: `Stamp`; \} \| \{ `connection`: `string`; `kind`: `"connection-broken"`; `stamp`: `Stamp`; \} \| \{ `code`: `number` \| `null`; `kind`: `"exit"`; `signal`: `string` \| `null`; `stamp`: `Stamp`; \}
