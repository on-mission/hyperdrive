[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / StartSessionInput

# Type Alias: StartSessionInput

> **StartSessionInput** = `object`

What `startSession()` takes.

## Properties

### appendSystemPrompt?

> `optional` **appendSystemPrompt?**: `string`

***

### commandId?

> `optional` **commandId?**: `string`

***

### folder

> **folder**: `string`

***

### harnessOptions?

> `optional` **harnessOptions?**: `Readonly`\<`Record`\<`string`, `Readonly`\<`Record`\<`string`, `JsonValue`\>\>\>\>

***

### hostTools?

> `optional` **hostTools?**: readonly `string`[]

***

### images?

> `optional` **images?**: readonly (\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[]

***

### mcpServers?

> `optional` **mcpServers?**: readonly `object`[]

***

### metadata?

> `optional` **metadata?**: `Record`\<`string`, `JsonValue`\>

***

### model

> **model**: `string`

***

### prompt

> **prompt**: `string`

The first message; empty starts the session with none.

***

### provider

> **provider**: `string` = `identifierSchema`

***

### role?

> `optional` **role?**: `"system"` \| `"assistant"` \| `"user"`

***

### sessionId?

> `optional` **sessionId?**: `string`

***

### settings?

> `optional` **settings?**: `Record`\<`string`, `string` \| `boolean`\>

***

### vendorTools?

> `optional` **vendorTools?**: `object`

#### helpers?

> `optional` **helpers?**: `"leave"` \| `"off"`

#### memory?

> `optional` **memory?**: `"leave"` \| `"off"`

#### questions?

> `optional` **questions?**: `"leave"` \| `"off"`
