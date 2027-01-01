[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ApprovalAnswer

# Type Alias: ApprovalAnswer

> **ApprovalAnswer** = `string` \| \{ `choiceId`: `string`; `content?`: `never`; `note`: `string`; `response?`: `never`; \} \| \{ `choiceId`: `string`; `content`: `JsonObject`; `note?`: `never`; `response?`: `never`; \} \| \{ `choiceId?`: `never`; `content?`: `never`; `note?`: `never`; `response`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); \}

An approval's answer: the id of one of the request's choices; that id with
a note for the model, only for a choice that `takesNote`, or with content,
only for a choice with a `contentSchema`, each to be put unchanged into the
harness's own field for it; or the consumer's own JSON as `{ response }`,
sent as the harness's reply. Neither comes with a response.
