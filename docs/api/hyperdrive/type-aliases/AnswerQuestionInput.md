[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / AnswerQuestionInput

# Type Alias: AnswerQuestionInput

> **AnswerQuestionInput** = `object`

What `answerQuestion()` takes: answers to one open ask.

## Properties

### answers

> **answers**: `Readonly`\<`Record`\<`string`, [`QuestionAnswer`](QuestionAnswer.md)\>\>

Keyed by `AskedQuestion.id`. `options` are labels of that question's
options, several only when it is `multiSelect`; `text` only when it
`allowsText`. A question left out is unanswered.

***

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
