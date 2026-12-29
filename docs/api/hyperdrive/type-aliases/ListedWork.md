[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ListedWork

# Type Alias: ListedWork

> **ListedWork** = `object`

One item `listWork()` returns, and whether the harness listed it now or it
comes from the session's record.

## Properties

### from

> **from**: `"record"` \| `"harness"`

***

### work

> **work**: \{ `command?`: `string`; `createdInTurn?`: `string`; `exitCode?`: `number`; `helperId?`: `string`; `kind`: `"task"`; `outputPath?`: `string`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `what`: `"other"` \| `"command"` \| `"agent"` \| `"monitor"`; `workId`: `string`; \} \| \{ `createdInTurn?`: `string`; `expiresAt?`: `number`; `kind`: `"schedule"`; `lastAt?`: `number`; `nextAt?`: `number`; `prompt?`: `string`; `raw`: `JsonValue`; `runs?`: `number`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `when?`: \{ `afterMs?`: `number`; `at?`: `number`; `kind`: `"once"`; \} \| \{ `intervalMs`: `number`; `kind`: `"every"`; \} \| \{ `expression`: `string`; `kind`: `"cron"`; \}; `workId`: `string`; \} \| \{ `createdInTurn?`: `string`; `kind`: `"queued"`; `position?`: `number`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `text`: `string`; `title?`: `string`; `toolCallId?`: `string`; `workId`: `string`; \} = `heldWorkSchema`

#### Union Members

##### Type Literal

\{ `command?`: `string`; `createdInTurn?`: `string`; `exitCode?`: `number`; `helperId?`: `string`; `kind`: `"task"`; `outputPath?`: `string`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `what`: `"other"` \| `"command"` \| `"agent"` \| `"monitor"`; `workId`: `string`; \}

##### command?

> `optional` **command?**: `string`

##### createdInTurn?

> `optional` **createdInTurn?**: `string`

The turn whose tool call made it, when the harness says.

##### exitCode?

> `optional` **exitCode?**: `number`

##### helperId?

> `optional` **helperId?**: `string`

##### kind

> **kind**: `"task"`

##### outputPath?

> `optional` **outputPath?**: `string`

##### raw

> **raw**: `JsonValue` = `jsonValueSchema`

The harness's original, unchanged.

##### state

> **state**: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`

##### title?

> `optional` **title?**: `string`

The harness's own description, when it gives one.

##### toolCallId?

> `optional` **toolCallId?**: `string`

##### what

> **what**: `"other"` \| `"command"` \| `"agent"` \| `"monitor"`

##### workId

> **workId**: `string`

The harness's own id for it.

***

##### Type Literal

\{ `createdInTurn?`: `string`; `expiresAt?`: `number`; `kind`: `"schedule"`; `lastAt?`: `number`; `nextAt?`: `number`; `prompt?`: `string`; `raw`: `JsonValue`; `runs?`: `number`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `when?`: \{ `afterMs?`: `number`; `at?`: `number`; `kind`: `"once"`; \} \| \{ `intervalMs`: `number`; `kind`: `"every"`; \} \| \{ `expression`: `string`; `kind`: `"cron"`; \}; `workId`: `string`; \}

##### createdInTurn?

> `optional` **createdInTurn?**: `string`

The turn whose tool call made it, when the harness says.

##### expiresAt?

> `optional` **expiresAt?**: `number`

##### kind

> **kind**: `"schedule"`

##### lastAt?

> `optional` **lastAt?**: `number`

##### nextAt?

> `optional` **nextAt?**: `number`

##### prompt?

> `optional` **prompt?**: `string`

##### raw

> **raw**: `JsonValue` = `jsonValueSchema`

The harness's original, unchanged.

##### runs?

> `optional` **runs?**: `number`

##### state

> **state**: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`

##### title?

> `optional` **title?**: `string`

The harness's own description, when it gives one.

##### toolCallId?

> `optional` **toolCallId?**: `string`

##### when?

> `optional` **when?**: \{ `afterMs?`: `number`; `at?`: `number`; `kind`: `"once"`; \} \| \{ `intervalMs`: `number`; `kind`: `"every"`; \} \| \{ `expression`: `string`; `kind`: `"cron"`; \}

When it runs, as structured as the harness gives it: absent when the
harness gives only a description (then in `title`). A one-off carries
a time (`at`) or a delay from the creating tool call (`afterMs`),
whichever the harness says; Hyper computes neither from the other.

##### workId

> **workId**: `string`

The harness's own id for it.

***

##### Type Literal

\{ `createdInTurn?`: `string`; `kind`: `"queued"`; `position?`: `number`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `text`: `string`; `title?`: `string`; `toolCallId?`: `string`; `workId`: `string`; \}

##### createdInTurn?

> `optional` **createdInTurn?**: `string`

The turn whose tool call made it, when the harness says.

##### kind

> **kind**: `"queued"`

##### position?

> `optional` **position?**: `number`

##### raw

> **raw**: `JsonValue` = `jsonValueSchema`

The harness's original, unchanged.

##### state

> **state**: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`

##### text

> **text**: `string`

##### title?

> `optional` **title?**: `string`

The harness's own description, when it gives one.

##### toolCallId?

> `optional` **toolCallId?**: `string`

##### workId

> **workId**: `string`

The harness's own id for it.
