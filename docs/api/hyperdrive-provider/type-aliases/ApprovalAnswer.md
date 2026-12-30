[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ApprovalAnswer

# Type Alias: ApprovalAnswer

> **ApprovalAnswer** = `string` \| \{ `choiceId`: `string`; `note`: `string`; `response?`: `never`; \} \| \{ `choiceId?`: `never`; `note?`: `never`; `response`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \}

An approval's answer: the id of one of the request's choices; that id with
a note for the model, only for a choice that `takesNote`, to be put
unchanged into the harness's own field for it; or the consumer's own JSON
as `{ response }`, sent as the harness's reply. A note never comes with a
response.
