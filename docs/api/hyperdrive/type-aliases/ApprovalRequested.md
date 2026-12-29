[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ApprovalRequested

# Type Alias: ApprovalRequested

> **ApprovalRequested** = `object`

The agent asks for permission. Answer with `answerApproval()` and the id
of one of `choices`. `request` is the harness's original request.

## Properties

### approvalId

> **approvalId**: `string` = `nonEmptyText`

***

### at

> **at**: `number` = `instantSchema`

***

### blocking?

> `optional` **blocking?**: `false`

`false`: the harness carries on without the answer. Such an approval
does not make the session wait, does not hold queued messages, and
does not close at a turn boundary; it closes when answered or when the
agent ends. Absent: the harness waits, as for every other approval.

***

### choices

> **choices**: [`ApprovalChoice`](ApprovalChoice.md)[]

***

### formatVersion

> **formatVersion**: `1`

***

### helperId?

> `optional` **helperId?**: `string`

***

### id

> **id**: `string` = `identifierSchema`

***

### itemId?

> `optional` **itemId?**: `string`

***

### reason?

> `optional` **reason?**: `string`

***

### request?

> `optional` **request?**: `JsonValue`

***

### sessionId

> **sessionId**: `string` = `identifierSchema`

***

### subject

> **subject**: \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \} = `approvalSubjectSchema`

***

### toolCallId?

> `optional` **toolCallId?**: `string`

***

### turnId?

> `optional` **turnId?**: `string`

***

### type

> **type**: `"approval.requested"`
