[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / WorkResult

# Type Alias: WorkResult

> **WorkResult** = \{ `op`: `"list"`; `work`: readonly [`HeldWork`](../../hyperdrive/type-aliases/HeldWork.md)[]; \} \| \{ `op`: `"read-output"`; `output`: [`WorkOutput`](WorkOutput.md); \} \| \{ `op`: `"cancel"` \| `"cancel-all"` \| `"reorder"` \| `"edit"` \| `"start"`; `raw`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \} \| \{ `refused`: [`Failure`](Failure.md); \}

The harness's answer to a `work` command.

## Union Members

### Type Literal

\{ `op`: `"list"`; `work`: readonly [`HeldWork`](../../hyperdrive/type-aliases/HeldWork.md)[]; \}

***

### Type Literal

\{ `op`: `"read-output"`; `output`: [`WorkOutput`](WorkOutput.md); \}

***

### Type Literal

\{ `op`: `"cancel"` \| `"cancel-all"` \| `"reorder"` \| `"edit"` \| `"start"`; `raw`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \}

#### op

> `readonly` **op**: `"cancel"` \| `"cancel-all"` \| `"reorder"` \| `"edit"` \| `"start"`

#### raw

> `readonly` **raw**: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

The harness's own reply, unchanged.

***

### Type Literal

\{ `refused`: [`Failure`](Failure.md); \}
