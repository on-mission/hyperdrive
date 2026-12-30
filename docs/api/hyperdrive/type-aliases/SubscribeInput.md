[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SubscribeInput

# Type Alias: SubscribeInput

> **SubscribeInput** = `object`

What `subscribe()` takes.

## Properties

### after

> **after**: `string` \| [`ConversationCursor`](ConversationCursor.md) \| `null`

Use `'end'` to subscribe from the current head without replay.

***

### onDrop?

> `optional` **onDrop?**: (`drop`) => `void`

#### Parameters

##### drop

[`SubscriberDrop`](SubscriberDrop.md)

#### Returns

`void`

***

### onPosition?

> `optional` **onPosition?**: (`position`) => `void` \| `Promise`\<`void`\>

Called with sequence admission metadata before any entries.

#### Parameters

##### position

[`SequencePosition`](SequencePosition.md)

#### Returns

`void` \| `Promise`\<`void`\>

***

### raw?

> `optional` **raw?**: `boolean`

***

### sessionId

> **sessionId**: `string`

***

### types?

> `optional` **types?**: readonly [`SharedEntry`](SharedEntry.md)\[`"type"`\][]

Only entries of these types. The same list `read` takes. Live entries
are filtered the same way.
