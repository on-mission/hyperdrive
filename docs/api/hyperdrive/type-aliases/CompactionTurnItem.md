[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / CompactionTurnItem

# Type Alias: CompactionTurnItem

> **CompactionTurnItem** = \{ `images?`: `Extract`\<[`ConversationItem`](ConversationItem.md), \{ `kind`: `"message"`; \}\>\[`"images"`\]; `text`: `string`; `turnId`: [`TurnId`](TurnId.md) \| `null`; `type`: `"user_message"`; \} \| \{ `text`: `string`; `turnId`: [`TurnId`](TurnId.md); `type`: `"reasoning"`; \} \| \{ `args`: `unknown`; `exitCode?`: `number`; `files`: `string`[]; `output`: `string`; `status`: `string`; `subject?`: `string`; `toolCallId`: `string`; `toolKind`: `string`; `toolName`: `string`; `turnId`: [`TurnId`](TurnId.md); `type`: `"tool_call"`; \} \| \{ `label?`: `string`; `text`: `string`; `turnId`: [`TurnId`](TurnId.md) \| `null`; `type`: `"assistant_message"`; \} \| \{ `context?`: `string`; `item`: `Exclude`\<[`ConversationItem`](ConversationItem.md), \{ `kind`: `"message"` \| `"answer"`; \}\>; `turnId`: [`TurnId`](TurnId.md) \| `null`; `type`: `"conversation_item"`; \}

One item of a turn in a `CompactionSlice`.
