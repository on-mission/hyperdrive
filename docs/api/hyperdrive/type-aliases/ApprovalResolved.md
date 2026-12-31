[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ApprovalResolved

# Type Alias: ApprovalResolved

> **ApprovalResolved** = \{ `approvalId`: `string`; `at`: `number`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `responseGiven?`: `true`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `content?`: `Record`\<`string`, `JsonValue`\>; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"approved"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `outcome`: `"declined"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"responded"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `by`: `"stop"` \| `"choice"` \| `"turn-end"`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"cancelled"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"disconnected"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"withdrawn"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

An approval closed, and how.

## Union Members

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `responseGiven?`: `true`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

***

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `content?`: `Record`\<`string`, `JsonValue`\>; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"approved"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

#### approvalId

> **approvalId**: `string` = `nonEmptyText`

#### at

> **at**: `number` = `instantSchema`

#### choiceId

> **choiceId**: `string` = `nonEmptyText`

#### content?

> `optional` **content?**: `Record`\<`string`, `JsonValue`\>

The content sent with the choice, as given.

#### formatVersion

> **formatVersion**: `1`

#### helperId?

> `optional` **helperId?**: `string`

#### id

> **id**: `string` = `identifierSchema`

#### itemId?

> `optional` **itemId?**: `string`

#### outcome

> **outcome**: `"approved"`

#### sessionId

> **sessionId**: `string` = `identifierSchema`

#### turnId?

> `optional` **turnId?**: `string`

#### type

> **type**: `"approval.resolved"`

***

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `outcome`: `"declined"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

#### approvalId

> **approvalId**: `string` = `nonEmptyText`

#### at

> **at**: `number` = `instantSchema`

#### choiceId

> **choiceId**: `string` = `nonEmptyText`

#### formatVersion

> **formatVersion**: `1`

#### helperId?

> `optional` **helperId?**: `string`

#### id

> **id**: `string` = `identifierSchema`

#### itemId?

> `optional` **itemId?**: `string`

#### note?

> `optional` **note?**: `string`

The note sent to the model with the decline, as given.

#### outcome

> **outcome**: `"declined"`

#### sessionId

> **sessionId**: `string` = `identifierSchema`

#### turnId?

> `optional` **turnId?**: `string`

#### type

> **type**: `"approval.resolved"`

***

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"responded"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

***

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `by`: `"stop"` \| `"choice"` \| `"turn-end"`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"cancelled"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

***

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"disconnected"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

***

### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"withdrawn"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}
