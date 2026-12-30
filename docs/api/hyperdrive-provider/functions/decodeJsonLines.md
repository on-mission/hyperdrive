[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / decodeJsonLines

# Function: decodeJsonLines()

> **decodeJsonLines**(`state`, `entry`, `context`, `direction?`, `connection?`): readonly [`JsonLine`](../type-aliases/JsonLine.md)[]

Decode JSON lines, preserving malformed lines as text at their original anchors.

## Parameters

### state

[`DecoderState`](../type-aliases/DecoderState.md)

### entry

[`RecordEntry`](../type-aliases/RecordEntry.md)

### context

[`FoldContext`](../interfaces/FoldContext.md)

### direction?

`"in"` \| `"out"` = `'in'`

### connection?

`string` = `'stdio#0'`

## Returns

readonly [`JsonLine`](../type-aliases/JsonLine.md)[]
