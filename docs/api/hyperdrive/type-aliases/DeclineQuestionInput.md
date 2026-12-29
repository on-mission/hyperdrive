[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / DeclineQuestionInput

# Type Alias: DeclineQuestionInput

> **DeclineQuestionInput** = `object`

What `declineQuestion()` takes: an open ask that no answer is coming for.

## Properties

### commandId?

> `optional` **commandId?**: `string`

***

### metadata?

> `optional` **metadata?**: `JsonObject`

Opaque consumer data, recorded on `question.answered`.

***

### questionId

> **questionId**: `string`

The ask's `questionId`, from its `question` event.

***

### sessionId

> **sessionId**: `string`
