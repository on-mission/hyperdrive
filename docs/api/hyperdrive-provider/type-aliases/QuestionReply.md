[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / QuestionReply

# Type Alias: QuestionReply

> **QuestionReply** = \{ `answers`: [`QuestionAnswers`](../../hyperdrive/type-aliases/QuestionAnswers.md); `text`: `string`; \} \| \{ `declined`: `true`; \}

What an `answer` command carries for a question: the answers keyed by
question id and the same answers as one text (`answersText`), or
`declined`, no answer is coming. A provider sends the harness its own
answer shape built from `answers`, or `text` when the harness is answered
by a message; a decline is the harness's own way of saying no.
