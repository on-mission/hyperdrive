[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / WorkRequest

# Type Alias: WorkRequest

> **WorkRequest** = \{ `op`: `"list"`; \} \| \{ `op`: `"cancel"`; `workId`: `string`; \} \| \{ `op`: `"cancel-all"`; \} \| \{ `op`: `"read-output"`; `workId`: `string`; \} \| \{ `op`: `"reorder"`; `workIds`: readonly `string`[]; \} \| \{ `op`: `"edit"`; `text`: `string`; `workId`: `string`; \} \| \{ `op`: `"start"`; `workId`: `string`; \}

A request about the work the harness is holding, sent to the running
agent with the `work` command. `cancel` calls the harness's own cancel;
`reorder`, `edit` and `start` are the harness's own controls for its
queued messages, offered only where `support.work.queuedControls` lists
them.

## Union Members

### Type Literal

\{ `op`: `"list"`; \}

***

### Type Literal

\{ `op`: `"cancel"`; `workId`: `string`; \}

***

### Type Literal

\{ `op`: `"cancel-all"`; \}

The harness's own "cancel everything", where that is all it offers.

***

### Type Literal

\{ `op`: `"read-output"`; `workId`: `string`; \}

***

### Type Literal

\{ `op`: `"reorder"`; `workIds`: readonly `string`[]; \}

***

### Type Literal

\{ `op`: `"edit"`; `text`: `string`; `workId`: `string`; \}

***

### Type Literal

\{ `op`: `"start"`; `workId`: `string`; \}
