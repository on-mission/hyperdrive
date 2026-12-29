[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / QuestionAsked

# Type Alias: QuestionAsked

> **QuestionAsked** = `object`

The agent asks one or more questions. Answer them together with
`answerQuestion()`.

## Properties

### at

> **at**: `number` = `instantSchema`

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

### questionId

> **questionId**: `string`

***

### questions

> **questions**: \[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\]

***

### request

> **request**: `JsonValue` = `jsonValueSchema`

The harness's original request, unchanged.

***

### sessionId

> **sessionId**: `string` = `identifierSchema`

***

### turnId?

> `optional` **turnId?**: `string`

***

### type

> **type**: `"question"`
