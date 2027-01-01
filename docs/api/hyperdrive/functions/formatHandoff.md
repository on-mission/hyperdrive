[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / formatHandoff

# Function: formatHandoff()

> **formatHandoff**(`parts`, `options?`): `object`

## Parameters

### parts

readonly ((\{ `answers`: `object`[]; `continued?`: `true`; `endedAt`: `number` \| `null`; `final`: \{ `id`: `string`; `label?`: `string`; `text`: `string`; \} \| `null`; `first`: \{ `id`: `string`; `images?`: (\{ `data?`: ... \| ...; `mediaType?`: ... \| ...; `path`: `string`; `prompt?`: ... \| ...; `url?`: ... \| ...; \} \| \{ `data?`: ... \| ...; `mediaType?`: ... \| ...; `path?`: ... \| ...; `prompt?`: ... \| ...; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: ... \| ...; `path?`: ... \| ...; `prompt?`: ... \| ...; `url?`: ... \| ...; \})[]; `metadata?`: `Record`\<`string`, `JsonValue`\>; `role?`: `"system"` \| `"assistant"`; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `text`: `string`; \} \| `null`; `harnessSummary`: `string` \| `null`; `id`: `string` & `$brand`\<`"TurnId"`\>; `kind`: `"turn"`; `messages`: `object`[]; `model`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null`; `outcome`: `"completed"` \| `"failed"` \| `"interrupted"` \| `"stopped"` \| `null`; `requests`: `object`[]; `startedAt`: `number`; `startedBy`: \{ `cause?`: \{ `what`: `"other"` \| `"schedule"` \| `"task-done"` \| `"monitor"` \| `"queued"` \| `"helper-done"` \| `"goal"`; `workId?`: `string`; \}; `kind`: `"vendor"`; \} \| \{ `kind`: `"continue"`; `turnId`: `string`; \} \| `null`; `tools`: `object`[]; `vendorTurnId`: `string` \| `null`; \} \| \{ `kind`: `"summary"`; `replaces`: (`string` & `$brand`\<`"TurnId"`\>)[]; `text`: `string`; \} \| \{ `kind`: `"harness-summary"`; `text`: `string`; \} \| \{ `items`: (\{ `id`: `string`; `images?`: (\{ `data?`: ...; `mediaType?`: ...; `path`: ...; `prompt?`: ...; `url?`: ...; \} \| \{ `data?`: ...; `mediaType?`: ...; `path?`: ...; `prompt?`: ...; `url`: ...; \} \| \{ `data`: ...; `mediaType?`: ...; `path?`: ...; `prompt?`: ...; `url?`: ...; \})[]; `kind`: `"message"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `role?`: `"system"` \| `"assistant"`; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `text`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"answer"`; `label?`: `string`; `text`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"question"`; `question`: \{ `questionId`: `string`; `questions`: \[\{ `allowsText`: `boolean`; `header?`: ... \| ...; `id`: `string`; `multiSelect`: `boolean`; `options`: ...[]; `secret?`: ... \| ...; `text`: `string`; \}, ...\{ allowsText: boolean; header?: (...) \| (...); id: string; multiSelect: boolean; options: (...)\[\]; secret?: (...) \| (...); text: string \}\[\]\]; `request`: `JsonValue`; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"approval"`; `request`: \{ `approvalId`: `string`; `choices`: [`ApprovalChoice`](../type-aliases/ApprovalChoice.md)[]; `reason?`: `string`; `request?`: JsonValue \| undefined; `subject`: \{ `command`: `string`; `cwd?`: ... \| ...; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[..., `...(...)[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[..., `...(...)[]`\]; \} \| \{ `command?`: ... \| ...; `host`: `string`; `kind`: `"network"`; `url?`: ... \| ...; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: ... \| ...; \} \| \{ `kind`: `"mcp-tool"`; `server?`: ... \| ...; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: ...[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `id`: `string`; `kind`: `"decision"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `of`: `string` \| `null`; `outcome`: `"unknown"` \| `"cancelled"` \| `"approved"` \| `"declined"` \| `"responded"` \| `"disconnected"` \| `"withdrawn"` \| `"answered"`; `submitted?`: \{ `answers`: `Record`\<`string`, ... \| ...\>; `text`: `string`; \} \| \{ `choiceId`: `string`; `content?`: `Record`\<..., ...\>; `note?`: `string`; \} \| \{ `response`: `JsonValue`; \}; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} \| \{ `collapsedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `id`: `string`; `kind`: `"compaction"`; `summary`: `string`; `turnId`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \})[]; `kind`: `"between"`; \}) & `object`)[]

### options?

#### limits?

`false` \| [`HandoffLimits`](../type-aliases/HandoffLimits.md)

`false` leaves nothing out and cuts nothing.

#### summary?

`string` \| \{ `from`: `string` & `$brand`\<`"TurnId"`\>; `source?`: `"agent"` \| `"caller"`; `text`: `string`; `to`: `string` & `$brand`\<`"TurnId"`\>; \} \| `null`

## Returns

`object`

### included

> **included**: (`string` & `$brand`\<`"TurnId"`\>)[]

### leftOut

> **leftOut**: `object`[]

### text

> **text**: `string`
