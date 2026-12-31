[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ConversationItem

# Type Alias: ConversationItem

> **ConversationItem** = \{ `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `kind`: `"message"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `role?`: `"system"` \| `"assistant"`; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `text`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"answer"`; `label?`: `string`; `text`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"question"`; `question`: \{ `questionId`: `string`; `questions`: \[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\]; `request`: `JsonValue`; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"approval"`; `request`: \{ `approvalId`: `string`; `choices`: [`ApprovalChoice`](ApprovalChoice.md)[]; `reason?`: `string`; `request?`: `JsonValue`; `subject`: \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"decision"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `of`: `string` \| `null`; `outcome`: `"unknown"` \| `"cancelled"` \| `"approved"` \| `"declined"` \| `"responded"` \| `"disconnected"` \| `"withdrawn"` \| `"answered"`; `submitted?`: \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `text`: `string`; \} \| \{ `choiceId`: `string`; `content?`: `Record`\<`string`, `JsonValue`\>; `note?`: `string`; \} \| \{ `response`: `JsonValue`; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `collapsedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `id`: `string`; `kind`: `"compaction"`; `summary`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}

One item of a conversation as `readConversation()` returns it.

## Union Members

### Type Literal

\{ `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `kind`: `"message"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `role?`: `"system"` \| `"assistant"`; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `text`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}

#### id

> **id**: `string` = `identifierSchema`

#### images?

> `optional` **images?**: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]

#### kind

> **kind**: `"message"`

#### metadata?

> `optional` **metadata?**: `Record`\<`string`, `JsonValue`\>

The consumer's data, as sent.

#### role?

> `optional` **role?**: `"system"` \| `"assistant"`

The message's role, when it is not 'user'.

#### sentBy?

> `optional` **sentBy?**: `object`

Present when the harness reports a message this Hyper did not send.

##### sentBy.clientId?

> `optional` **clientId?**: `string`

##### sentBy.kind

> **kind**: `"vendor"`

#### text

> **text**: `string`

#### turnId

> **turnId**: `string` & `$brand`\<`"TurnId"`\> \| `null`

***

### Type Literal

\{ `id`: `string`; `kind`: `"answer"`; `label?`: `string`; `text`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}

***

### Type Literal

\{ `id`: `string`; `kind`: `"question"`; `question`: \{ `questionId`: `string`; `questions`: \[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\]; `request`: `JsonValue`; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}

***

### Type Literal

\{ `id`: `string`; `kind`: `"approval"`; `request`: \{ `approvalId`: `string`; `choices`: [`ApprovalChoice`](ApprovalChoice.md)[]; `reason?`: `string`; `request?`: `JsonValue`; `subject`: \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}

***

### Type Literal

\{ `id`: `string`; `kind`: `"decision"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `of`: `string` \| `null`; `outcome`: `"unknown"` \| `"cancelled"` \| `"approved"` \| `"declined"` \| `"responded"` \| `"disconnected"` \| `"withdrawn"` \| `"answered"`; `submitted?`: \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `text`: `string`; \} \| \{ `choiceId`: `string`; `content?`: `Record`\<`string`, `JsonValue`\>; `note?`: `string`; \} \| \{ `response`: `JsonValue`; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}

#### id

> **id**: `string` = `identifierSchema`

#### kind

> **kind**: `"decision"`

#### metadata?

> `optional` **metadata?**: `Record`\<`string`, `JsonValue`\>

The consumer's data from the send that answered the question.

#### of

> **of**: `string` \| `null`

The request entry id, or null if the request is missing from history.

#### outcome

> **outcome**: `"unknown"` \| `"cancelled"` \| `"approved"` \| `"declined"` \| `"responded"` \| `"disconnected"` \| `"withdrawn"` \| `"answered"`

#### submitted?

> `optional` **submitted?**: \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `text`: `string`; \} \| \{ `choiceId`: `string`; `content?`: `Record`\<`string`, `JsonValue`\>; `note?`: `string`; \} \| \{ `response`: `JsonValue`; \}

#### turnId

> **turnId**: `string` & `$brand`\<`"TurnId"`\> \| `null`

***

### Type Literal

\{ `collapsedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `id`: `string`; `kind`: `"compaction"`; `summary`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}
