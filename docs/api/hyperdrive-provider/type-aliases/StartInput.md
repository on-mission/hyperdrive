[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / StartInput

# Type Alias: StartInput\<Body\>

> **StartInput**\<`Body`\> = `object` & (\{ `mode`: `"new"`; \} \| \{ `body`: `Body` \| `null`; `mode`: `"resume"`; `resume`: [`ResumeHandle`](ResumeHandle.md); \} \| \{ `ephemeral?`: `boolean`; `mode`: `"fork"`; `point`: [`ForkPoint`](ForkPoint.md); `source`: [`ResumeHandle`](ResumeHandle.md); \} \| \{ `body`: `Body`; `mode`: `"continue"`; \})

The same session facts are passed to launch and replay.

## Type Parameters

### Body

`Body` *extends* [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

## Type Declaration

### activeTurnId?

> `readonly` `optional` **activeTurnId?**: `string` \| `null`

Active turn already committed by the previous host, if any.

### beforeResume?

> `readonly` `optional` **beforeResume?**: [`BeforeResume`](BeforeResume.md)

With `mode: 'resume'` only, to an agent that lists the command in its
`beforeResume`: send this command before resuming the conversation and
answer it with `goal-result`, as if it had been encoded.

### folder

> `readonly` **folder**: `string`

Working folder for the agent process.

### incarnation

> `readonly` **incarnation**: [`Incarnation`](Incarnation.md)

### nodeBinary

> `readonly` **nodeBinary**: `string`

Node executable Hyper uses for its helper programs.

### sessionId

> `readonly` **sessionId**: [`SessionId`](SessionId.md)

### settings

> `readonly` **settings**: [`SessionSettings`](SessionSettings.md)

### socketRoot?

> `readonly` `optional` **socketRoot?**: `string`

Keeper's socket directory, supplied by the session manager.

### tools

> `readonly` **tools**: [`DeclaredToolSet`](DeclaredToolSet.md)
