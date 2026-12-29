[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / OpenRequest

# Type Alias: OpenRequest

> **OpenRequest** = \{ `kind`: `"approval"`; `origin`: [`RequestOrigin`](../interfaces/RequestOrigin.md); `subject`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \} \| \{ `confirmsAnswers?`: `true`; `kind`: `"question"`; `origin`: [`RequestOrigin`](../interfaces/RequestOrigin.md); `question`: [`AskEvent`](AskEvent.md); \} \| \{ `available?`: `boolean`; `callId`: `string`; `input`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); `kind`: `"tool-call"`; `origin`: [`RequestOrigin`](../interfaces/RequestOrigin.md); `schemaVersion`: `number`; `tool`: `string`; `toolId?`: `string`; \}

What the agent is waiting for.

## Union Members

### Type Literal

\{ `kind`: `"approval"`; `origin`: [`RequestOrigin`](../interfaces/RequestOrigin.md); `subject`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \}

#### kind

> `readonly` **kind**: `"approval"`

#### origin

> `readonly` **origin**: [`RequestOrigin`](../interfaces/RequestOrigin.md)

#### subject

> `readonly` **subject**: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

Full public approval payload, including the subject and choices.

***

### Type Literal

\{ `confirmsAnswers?`: `true`; `kind`: `"question"`; `origin`: [`RequestOrigin`](../interfaces/RequestOrigin.md); `question`: [`AskEvent`](AskEvent.md); \}

#### confirmsAnswers?

> `readonly` `optional` **confirmsAnswers?**: `true`

The harness reports whether it accepted an answer.

#### kind

> `readonly` **kind**: `"question"`

#### origin

> `readonly` **origin**: [`RequestOrigin`](../interfaces/RequestOrigin.md)

#### question

> `readonly` **question**: [`AskEvent`](AskEvent.md)

The `question` event: `questionId`, every question of the ask in
`questions`, and the harness's original `request`. Fill only the
fields the harness gave.

***

### Type Literal

\{ `available?`: `boolean`; `callId`: `string`; `input`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); `kind`: `"tool-call"`; `origin`: [`RequestOrigin`](../interfaces/RequestOrigin.md); `schemaVersion`: `number`; `tool`: `string`; `toolId?`: `string`; \}

#### available?

> `readonly` `optional` **available?**: `boolean`

Whether this tool was in the provider's effective set at this record position.

#### callId

> `readonly` **callId**: `string`

The vendor's own call id (Codex callId, Claude tool_use id).

#### input

> `readonly` **input**: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

#### kind

> `readonly` **kind**: `"tool-call"`

#### origin

> `readonly` **origin**: [`RequestOrigin`](../interfaces/RequestOrigin.md)

#### schemaVersion

> `readonly` **schemaVersion**: `number`

#### tool

> `readonly` **tool**: `string`

#### toolId?

> `readonly` `optional` **toolId?**: `string`

Selected consumer tool ID at the call’s record position; omit for legacy name lookup.
