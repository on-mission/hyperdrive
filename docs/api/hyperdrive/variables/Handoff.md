[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Handoff

# Variable: Handoff

> `const` **Handoff**: `object`

The text a session hands its new provider on a switch, and the facts
about it: which turns it covers, carries and cuts. Built from the log
alone, so the same log builds the same handoff.

## Type Declaration

### estimate

> **estimate**: (`text`) => `number`

Estimated tokens for the published handoff metadata.

#### Parameters

##### text

`string`

#### Returns

`number`

### isNewWork

> **isNewWork**: (`entry`) => `boolean`

Whether `entry` is new work that a switch must not move elsewhere.

#### Parameters

##### entry

\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `mode?`: `"full"` \| `"delta"`; `sessionId`: `string`; `switchEntryId`: `string`; `turnId?`: `string`; `turnStartedId`: `string`; `type`: `"session.handoff"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `questionId`: `string`; `questions`: \[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\]; `request`: `JsonValue`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"question"`; \} \| \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `outcome?`: `undefined`; `questionId`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"question.answered"`; \} \| \{ `answers`: `Record`\<`string`, `never`\>; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `outcome`: `"declined"`; `questionId`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"question.answered"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `blocking?`: `false`; `choices`: [`ApprovalChoice`](../type-aliases/ApprovalChoice.md)[]; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `reason?`: `string`; `request?`: `JsonValue`; `sessionId`: `string`; `subject`: \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}; `toolCallId?`: `string`; `turnId?`: `string`; `type`: `"approval.requested"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `by`: `"stop"` \| `"choice"` \| `"turn-end"`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"cancelled"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `responseGiven?`: `true`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"approved"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `outcome`: `"declined"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"responded"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"disconnected"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"withdrawn"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId?`: `string`; `command`: `"approve"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `response?`: `JsonValue`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `queue?`: `boolean`; `sessionId`: `string`; `state`: `"intent"`; `text`: `string`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `formatVersion`: `1`; `goal`: \{ `action`: `"set"`; `objective`: `string`; `tokenBudget?`: `number`; \} \| \{ `action`: `"pause"`; \} \| \{ `action`: `"resume"`; \} \| \{ `action`: `"clear"`; \}; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `questionId`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `questionId`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `digest`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `digest`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `digest`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"stopped"` \| `"idle"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"idle"` \| `"released"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"started"` \| `"handed-over"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `goal`: \{ `objective`: `string`; `raw`: `JsonValue`; `secondsUsed?`: `number`; `status`: `"complete"` \| `"active"` \| `"paused"` \| `"halted"`; `tokenBudget?`: `number`; `tokensUsed?`: `number`; `vendorStatus`: `string`; \} \| `null`; `turnId`: `string` \| `null`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"answered"` \| `"queued"` \| `"started"` \| `"steered"` \| `"handed-over"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"approve"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `outcome`: `"unknown"` \| `"cancelled"` \| `"declined"` \| `"approved"` \| `"responded"` \| `"disconnected"` \| `"withdrawn"`; `result`: `"unknown"` \| `"cancelled"` \| `"answered"` \| `"disconnected"` \| `"withdrawn"`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"approve"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"approve"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `outcome`: `"answered"` \| `"declined"`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `outcome`: `"answered"` \| `"declined"`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `compactionId`: `string`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `restorationId`: `string`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `bindingId`: `string`; `delivery`: \{ `state`: `"delivered"`; \} \| \{ `failure`: `string`; `state`: `"pending"`; \}; `mode`: `"full"` \| `"delta"`; `resumed`: `boolean`; `selection`: \{ `model`: `string`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; \}; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `folder`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `sessionId`: `string`; `settings?`: `Record`\<`string`, `string` \| `boolean`\>; `turnId?`: `string`; `type`: `"session.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `from`: \{ `bindingId`: `string`; `ephemeral`: `boolean`; `sessionId`: `string`; `throughTurn`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"session.forked"`; \} \| \{ `at`: `number`; `byModel?`: `object`[]; `context`: \{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \}; `cost`: \{ `source`: `"vendor"` \| `"estimate"`; `usd`: `number`; \} \| `null`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string` \| `null`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null`; `sessionId`: `string`; `tokens`: \{ `cacheCreation`: `number` \| `null`; `cacheCreationExtended?`: `number` \| `null`; `cachedRead`: `number` \| `null`; `input`: `number` \| `null`; `output`: `number` \| `null`; `reasoning`: `number` \| `null`; `total`: `number` \| `null`; \}; `turnId`: `string`; `type`: `"usage"`; \} \| \{ `at`: `number`; `collapsedEventIds`: `string`[]; `collapsedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `collapsedTurns`: \{ `from`: `string` & `$brand`\<`"TurnId"`\>; `to`: `string` & `$brand`\<`"TurnId"`\>; \}; `compactionId`: `string`; `composedText`: `string`; `direction`: `"up"` \| `"down"`; `filesChanged`: `string`[]; `formatVersion`: `1`; `fromBindingId`: `string`; `handoff`: `string`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `nativePrefix`: `boolean`; `pivotTurn`: `string` & `$brand`\<`"TurnId"`\>; `sessionId`: `string`; `summary`: `string`; `summaryUsage?`: \{ `provider`: `string`; `records`: `object`[]; \}; `toBindingId`: `string`; `transcriptPath`: `string` \| `null`; `turnId?`: `string`; `type`: `"session.compacted"`; `userMessages`: `object`[]; \} \| \{ `at`: `number`; `attemptId`: `string`; `commandId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `trigger?`: `"auto"` \| `"manual"`; `turnId`: `string` \| `null`; `type`: `"compaction.started"`; \} \| \{ `at`: `number`; `attemptId`: `string`; `by?`: `"stop"`; `commandId?`: `string`; `durationMs?`: `number`; `fallback?`: `true`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string` \| `null`; `outcome`: `"cancelled"` \| `"failed"` \| `"completed"` \| `"interrupted"`; `refusal?`: `"turn-running"`; `sessionId`: `string`; `summary?`: `string`; `tokensAfter?`: `number`; `tokensBefore?`: `number`; `trigger?`: `"auto"` \| `"manual"`; `turnId`: `string` \| `null`; `type`: `"compaction.finished"`; \} \| \{ `at`: `number`; `discardedEventIds`: `string`[]; `discardedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `discardedTurns`: \{ `from`: `string` & `$brand`\<`"TurnId"`\>; `to`: `string` & `$brand`\<`"TurnId"`\>; \}; `formatVersion`: `1`; `fromBindingId`: `string`; `handoff`: `string` \| `null`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `keptTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `nativePrefix`: `boolean`; `pivotTurn`: `string` & `$brand`\<`"TurnId"`\>; `restorationId`: `string`; `restoredMessageText`: `string`; `sessionId`: `string`; `toBindingId`: `string`; `turnId?`: `string`; `type`: `"session.restored"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `fromBindingId`: `string`; `handoff`: `string` \| `null`; `helperId?`: `string`; `hostTools`: `string`[]; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `toBindingId`: `string`; `turnId?`: `string`; `type`: `"session.rebound"`; \} \| \{ `at`: `number`; `attachments`: `object`[]; `deliveredWithContext?`: `boolean`; `estimatedTokens?`: `number`; `forkSummary`: `"failed"` \| `"unavailable"` \| `"unsupported"` \| `"used"`; `formatVersion`: `1`; `from`: \{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `seenThrough`: `string` \| `null`; \}; `handoff`: `string`; `helperId?`: `string`; `id`: `string`; `included?`: (`string` & `$brand`\<`"TurnId"`\>)[]; `itemId?`: `string`; `mode`: `"full"` \| `"delta"`; `omitted?`: (`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``)[]; `sessionId`: `string`; `to`: \{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `resumed`: `boolean`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; \}; `turnId?`: `string`; `turns`: \{ `first`: `string` & `$brand`\<`"TurnId"`\> \| `null`; `last`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}; `type`: `"session.switched"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `since`: `number`; `state`: `"failed"` \| `"idle"` \| `"working"` \| `"waiting"`; `turnId?`: `string`; `type`: `"session.state"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"work.changed"`; `work`: \{ `command?`: `string`; `createdInTurn?`: `string`; `exitCode?`: `number`; `helperId?`: `string`; `kind`: `"task"`; `outputPath?`: `string`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `what`: `"other"` \| `"command"` \| `"agent"` \| `"monitor"`; `workId`: `string`; \} \| \{ `createdInTurn?`: `string`; `expiresAt?`: `number`; `kind`: `"schedule"`; `lastAt?`: `number`; `nextAt?`: `number`; `prompt?`: `string`; `raw`: `JsonValue`; `runs?`: `number`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `when?`: \{ `afterMs?`: `number`; `at?`: `number`; `kind`: `"once"`; \} \| \{ `intervalMs`: `number`; `kind`: `"every"`; \} \| \{ `expression`: `string`; `kind`: `"cron"`; \}; `workId`: `string`; \} \| \{ `createdInTurn?`: `string`; `kind`: `"queued"`; `position?`: `number`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `text`: `string`; `title?`: `string`; `toolCallId?`: `string`; `workId`: `string`; \}; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `raw`: `JsonValue`; `sessionId`: `string`; `state`: `"cancelled"` \| `"failed"` \| `"done"`; `turnId?`: `string`; `type`: `"work.ended"`; `workId`: `string`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `startedBy?`: \{ `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `kind`: `"vendor"`; \} \| \{ `kind`: `"continue"`; `turnId`: `string`; \}; `turnId?`: `string`; `type`: `"turn.started"`; \} \| \{ `at`: `number`; `commandId`: `string`; `evidence`: `JsonValue`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId`: `string`; `type`: `"turn.confirmed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"completed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"interrupted"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"stopped"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `error`: `string`; `failure`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `batchId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `messageId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `sessionId`: `string`; `steer`: `boolean`; `text`: `string`; `turnId?`: `string`; `type`: `"message.user"`; `unconfirmed?`: `true`; \} \| \{ `actNow?`: `true`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `messageId`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"message.queued"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `outcome`: `"delivered"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.resolved"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `outcome`: `"failed"`; `reason`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.resolved"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `outcome`: `"unknown"`; `reason`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.resolved"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId`: `string`; `id`: `string`; `itemId?`: `string`; `name?`: `string`; `sessionId`: `string`; `toolCallId?`: `string`; `turnId?`: `string`; `type`: `"helper.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"` \| `"stopped"` \| `"completed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"helper.completed"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string`; `retrying`: `boolean`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"error"`; \} \| \{ `at`: `number`; `errors?`: `string`[]; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `kind?`: `"turn-summary"` \| `"conversation-summary"` \| `"goal-not-met"`; `message`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"notice"`; `vendorKind?`: `string`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `goal`: \{ `objective`: `string`; `raw`: `JsonValue`; `secondsUsed?`: `number`; `status`: `"complete"` \| `"active"` \| `"paused"` \| `"halted"`; `tokenBudget?`: `number`; `tokensUsed?`: `number`; `vendorStatus`: `string`; \}; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId`: `string` \| `null`; `type`: `"goal.updated"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"goal.cleared"`; \} \| \{ `at`: `number`; `diff`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId`: `string`; `type`: `"turn.diff"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `method`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"diagnostic.unmapped"`; \} \| \{ `at`: `number`; `contextWindow`: \{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null`; `formatVersion`: `1`; `harnessOptions?`: `Readonly`\<`Record`\<`string`, `Readonly`\<`Record`\<`string`, `JsonValue`\>\>\>\>; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `previousContext`: \{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \} \| `null`; `sessionId`: `string`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; `turnId?`: `string`; `type`: `"session.selection"`; \} \| \{ `at`: `number`; `credits`: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `plan`: `string` \| `null`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"limits"`; `windows`: `object`[]; \} \| \{ `at`: `number`; `explanation?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `planId`: `string`; `role?`: `"steps"` \| `"todos"` \| `"prose"` \| `"acp"`; `sessionId`: `string`; `state`: `"snapshot"`; `steps?`: `object`[]; `text?`: `string`; `turnId?`: `string`; `type`: `"plan"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `planId`: `string`; `role?`: `"steps"` \| `"todos"` \| `"prose"` \| `"acp"`; `sessionId`: `string`; `state`: `"cleared"`; `turnId?`: `string`; `type`: `"plan"`; \} \| \{ `at`: `number`; `delivery?`: `"async"`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `label?`: `"commentary"` \| `"partial_answer"` \| `"final_answer"`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"text.delta"`; \} \| \{ `at`: `number`; `citations?`: (\{ `cited?`: `string`; `note?`: `string`; `title?`: `string`; `url`: `string`; \} \| \{ `cited?`: `string`; `lineEnd?`: `number`; `lineStart?`: `number`; `note?`: `string`; `path`: `string`; `title?`: `string`; \} \| \{ `cited`: `string`; `title?`: `string`; \})[]; `delivery?`: `"async"`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `label?`: `"commentary"` \| `"partial_answer"` \| `"final_answer"`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"text.completed"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"reasoning.delta"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"reasoning.completed"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `input`: `string`; `itemId?`: `string`; `kind`: `"host"`; `name`: `string`; `nativeName`: `string`; `sessionId`: `string`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `input`: `string`; `itemId?`: `string`; `kind`: `"other"` \| `"command"` \| `"file-change"` \| `"web-search"` \| `"mcp"`; `name`: `string`; `sessionId`: `string`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `text`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.output"`; \} \| \{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `exitCode?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"completed"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \} \| \{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `exitCode?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"failed"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \} \| \{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"stopped"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `error`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string`; `retrying`: `boolean`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"error"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `frame`: `JsonValue`; `helperId?`: `string`; `id`: `string`; `issue?`: `string`; `itemId?`: `string`; `label?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"raw"`; \} \| \{ `at`: `number`; `batch?`: \{ `commandId`: `string`; `messageIds`: `string`[]; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `refusalCode?`: `string`; `sessionId`: `string`; `state`: `"handed-over"` \| `"missed"`; `turnId?`: `string`; `type`: `"message.handover"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.held"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.released"`; \}

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `mode?`: `"full"` \| `"delta"`; `sessionId`: `string`; `switchEntryId`: `string`; `turnId?`: `string`; `turnStartedId`: `string`; `type`: `"session.handoff"`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### mode?

`"full"` \| `"delta"` = `...`

What the delivered text carried: the switch's own `mode`, or `full`
when a resumed binding's vendor session was gone and it took the
whole conversation instead. Absent on lines older code wrote.

###### sessionId

`string` = `identifierSchema`

###### switchEntryId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### turnStartedId

`string` = `...`

The `turn.started` entry of the turn that delivered the handoff.

###### type

`"session.handoff"` = `...`

***

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `questionId`: `string`; `questions`: \[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\]; `request`: `JsonValue`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"question"`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### questionId

`string` = `...`

###### questions

\[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\] = `...`

###### request

`JsonValue` = `jsonValueSchema`

The harness's original request, unchanged.

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"question"` = `...`

***

###### Type Literal

\{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `outcome?`: `undefined`; `questionId`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"question.answered"`; \}

###### answers

`Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\> = `questionAnswersSchema`

What was given for each question, keyed by `AskedQuestion.id`.

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### metadata?

`Record`\<`string`, `JsonValue`\> = `...`

The consumer's `metadata` from the call that made this answer.

###### outcome?

`undefined` = `...`

###### questionId

`string` = `...`

###### sessionId

`string` = `identifierSchema`

###### text

`string` = `...`

The answers as one readable text, derived by Hyper for display.

###### turnId?

`string` = `...`

###### type

`"question.answered"` = `...`

***

###### Type Literal

\{ `answers`: `Record`\<`string`, `never`\>; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `outcome`: `"declined"`; `questionId`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"question.answered"`; \}

###### answers

`Record`\<`string`, `never`\> = `...`

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### metadata?

`Record`\<`string`, `JsonValue`\> = `...`

The consumer's `metadata` from the call that made this answer.

###### outcome

`"declined"` = `...`

###### questionId

`string` = `...`

###### sessionId

`string` = `identifierSchema`

###### text

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"question.answered"` = `...`

***

###### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `blocking?`: `false`; `choices`: [`ApprovalChoice`](../type-aliases/ApprovalChoice.md)[]; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `reason?`: `string`; `request?`: `JsonValue`; `sessionId`: `string`; `subject`: \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}; `toolCallId?`: `string`; `turnId?`: `string`; `type`: `"approval.requested"`; \}

###### approvalId

`string` = `nonEmptyText`

###### at

`number` = `instantSchema`

###### blocking?

`false` = `...`

`false`: the harness carries on without the answer. Such an approval
does not make the session wait, does not hold queued messages, and
does not close at a turn boundary; it closes when answered or when the
agent ends. Absent: the harness waits, as for every other approval.

###### choices

[`ApprovalChoice`](../type-aliases/ApprovalChoice.md)[] = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### reason?

`string` = `...`

###### request?

`JsonValue` = `...`

###### sessionId

`string` = `identifierSchema`

###### subject

\{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \} = `approvalSubjectSchema`

###### toolCallId?

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"approval.requested"` = `...`

***

###### Type Literal

\{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `outcome`: `"declined"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \}

###### approvalId

`string` = `nonEmptyText`

###### at

`number` = `instantSchema`

###### choiceId

`string` = `nonEmptyText`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### note?

`string` = `...`

The note sent to the model with the decline, as given.

###### outcome

`"declined"` = `...`

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"approval.resolved"` = `...`

***

###### Type Literal

\{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `queue?`: `boolean`; `sessionId`: `string`; `state`: `"intent"`; `text`: `string`; `turnId?`: `string`; `type`: `"command"`; \}

###### at

`number` = `instantSchema`

###### command

`"send"` = `...`

###### commandId

`string` = `identifierSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### images?

(\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[] = `...`

###### itemId?

`string` = `...`

###### kind?

`"system"` \| `"assistant"` = `...`

###### metadata?

`Record`\<`string`, `JsonValue`\> = `...`

###### queue?

`boolean` = `...`

The queued path was taken.

###### sessionId

`string` = `identifierSchema`

###### state

`"intent"` = `...`

###### text

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"command"` = `...`

***

###### Type Literal

\{ `at`: `number`; `byModel?`: `object`[]; `context`: \{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \}; `cost`: \{ `source`: `"vendor"` \| `"estimate"`; `usd`: `number`; \} \| `null`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string` \| `null`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null`; `sessionId`: `string`; `tokens`: \{ `cacheCreation`: `number` \| `null`; `cacheCreationExtended?`: `number` \| `null`; `cachedRead`: `number` \| `null`; `input`: `number` \| `null`; `output`: `number` \| `null`; `reasoning`: `number` \| `null`; `total`: `number` \| `null`; \}; `turnId`: `string`; `type`: `"usage"`; \}

###### at

`number` = `instantSchema`

###### byModel?

`object`[] = `...`

Filled only when this turn's requests were served by more than one
model. Each entry is that model's share of this turn, from frames
received during the turn. Nothing about a share is kept for the next
turn. Entries sum to this turn's `tokens` and `cost` where both are
known. `model` stays the model that answered. Absent means one model,
the same as a turn with no breakdown. A cumulative ledger is not a
source: Claude's `modelUsage` covers the conversation, so it is not
copied here.

###### context

\{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \} = `usageContextSchema`

###### context.limit

`number` \| `null` = `tokenCountSchema`

###### context.used

`number` \| `null` = `tokenCountSchema`

###### cost

\{ `source`: `"vendor"` \| `"estimate"`; `usd`: `number`; \} \| `null` = `usageCostSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### model

`string` \| `null` = `...`

###### modelName?

\{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null` = `...`

`model`'s name, filled by Hyper from the provider's mapping.

###### sessionId

`string` = `identifierSchema`

###### tokens

\{ `cacheCreation`: `number` \| `null`; `cacheCreationExtended?`: `number` \| `null`; `cachedRead`: `number` \| `null`; `input`: `number` \| `null`; `output`: `number` \| `null`; `reasoning`: `number` \| `null`; `total`: `number` \| `null`; \} = `usageTokensSchema`

###### tokens.cacheCreation

`number` \| `null` = `tokenCountSchema`

Total cache writes, both tiers.

###### tokens.cacheCreationExtended?

`number` \| `null` = `...`

The part of `cacheCreation` written at the vendor's longer cache
tier (Claude's 1-hour write, OpenAI's extended 12-hour write). A
provider that cannot tell the tiers apart omits it, and the
standard write rate applies. That is a known issue. Never guess
the split.

###### tokens.cachedRead

`number` \| `null` = `tokenCountSchema`

###### tokens.input

`number` \| `null` = `tokenCountSchema`

Includes cached tokens.

###### tokens.output

`number` \| `null` = `tokenCountSchema`

Includes reasoning tokens.

###### tokens.reasoning

`number` \| `null` = `tokenCountSchema`

A part of `output`.

###### tokens.total

`number` \| `null` = `tokenCountSchema`

###### turnId

`string` = `...`

###### type

`"usage"` = `...`

***

###### Type Literal

\{ `at`: `number`; `attemptId`: `string`; `by?`: `"stop"`; `commandId?`: `string`; `durationMs?`: `number`; `fallback?`: `true`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string` \| `null`; `outcome`: `"cancelled"` \| `"failed"` \| `"completed"` \| `"interrupted"`; `refusal?`: `"turn-running"`; `sessionId`: `string`; `summary?`: `string`; `tokensAfter?`: `number`; `tokensBefore?`: `number`; `trigger?`: `"auto"` \| `"manual"`; `turnId`: `string` \| `null`; `type`: `"compaction.finished"`; \}

###### at

`number` = `instantSchema`

###### attemptId

`string` = `identifierSchema`

###### by?

`"stop"` = `...`

Hyper ended the attempt because the consumer stopped the session
before the harness started it. The harness reported nothing.

###### commandId?

`string` = `...`

###### durationMs?

`number` = `...`

###### fallback?

`true` = `...`

The harness says the model could not write a summary, so it kept a
trimmed copy of the conversation instead.

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### message

`string` \| `null` = `...`

###### outcome

`"cancelled"` \| `"failed"` \| `"completed"` \| `"interrupted"` = `...`

###### refusal?

`"turn-running"` = `...`

The harness refused the request because a turn was running. No
compaction started; `compact()` throws this refusal.

###### sessionId

`string` = `identifierSchema`

###### summary?

`string` = `...`

The whole summary the harness wrote, unchanged.

###### tokensAfter?

`number` = `...`

###### tokensBefore?

`number` = `...`

###### trigger?

`"auto"` \| `"manual"` = `...`

###### turnId

`string` \| `null` = `...`

###### type

`"compaction.finished"` = `...`

***

###### Type Literal

\{ `at`: `number`; `attachments`: `object`[]; `deliveredWithContext?`: `boolean`; `estimatedTokens?`: `number`; `forkSummary`: `"failed"` \| `"unavailable"` \| `"unsupported"` \| `"used"`; `formatVersion`: `1`; `from`: \{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `seenThrough`: `string` \| `null`; \}; `handoff`: `string`; `helperId?`: `string`; `id`: `string`; `included?`: (`string` & `$brand`\<`"TurnId"`\>)[]; `itemId?`: `string`; `mode`: `"full"` \| `"delta"`; `omitted?`: (`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``)[]; `sessionId`: `string`; `to`: \{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `resumed`: `boolean`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; \}; `turnId?`: `string`; `turns`: \{ `first`: `string` & `$brand`\<`"TurnId"`\> \| `null`; `last`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}; `type`: `"session.switched"`; \}

###### at

`number` = `instantSchema`

###### attachments

`object`[] = `...`

###### deliveredWithContext?

`boolean` = `...`

True when the target took the session's appended system prompt
(`appendSystemPrompt`) inline in front of the handoff (a new binding on a
provider with `support.handoff.inlineContext`), so the model received
context, a blank line, then `handoff`.

###### estimatedTokens?

`number` = `...`

###### forkSummary

`"failed"` \| `"unavailable"` \| `"unsupported"` \| `"used"` = `...`

###### formatVersion

`1` = `...`

###### from

\{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `seenThrough`: `string` \| `null`; \} = `...`

###### from.bindingId

`string` = `identifierSchema`

###### from.model

`string` = `...`

###### from.modelName?

\{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} = `...`

###### from.modelName.family

`string` \| `null` = `...`

###### from.modelName.id

`string` = `...`

###### from.modelName.maker

`string` = `...`

###### from.modelName.version

`string` \| `null` = `...`

###### from.provider

`string` = `identifierSchema`

###### from.seenThrough

`string` \| `null` = `...`

The last entry the leaving binding saw: the one before this.

###### handoff

`string` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### included?

(`string` & `$brand`\<`"TurnId"`\>)[] = `...`

The turns the handoff text carries, by display id. Absent, with
`omitted`, when the caller wrote its own text and gave no built facts.

###### itemId?

`string` = `...`

###### mode

`"full"` \| `"delta"` = `...`

###### omitted?

(`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``)[] = `...`

What the handoff text left out: whole turns, or the parts it cut.

###### sessionId

`string` = `identifierSchema`

###### to

\{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `resumed`: `boolean`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; \} = `...`

###### to.bindingId

`string` = `identifierSchema`

###### to.model

`string` = `...`

###### to.modelName?

\{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} = `...`

###### to.modelName.family

`string` \| `null` = `...`

###### to.modelName.id

`string` = `...`

###### to.modelName.maker

`string` = `...`

###### to.modelName.version

`string` \| `null` = `...`

###### to.provider

`string` = `identifierSchema`

###### to.resumed

`boolean` = `...`

###### to.settings

`Record`\<`string`, `string` \| `boolean`\> = `settingsSchema`

###### turnId?

`string` = `...`

###### turns

\{ `first`: `string` & `$brand`\<`"TurnId"`\> \| `null`; `last`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \} = `...`

###### turns.first

`string` & `$brand`\<`"TurnId"`\> \| `null` = `...`

###### turns.last

`string` & `$brand`\<`"TurnId"`\> \| `null` = `...`

###### type

`"session.switched"` = `...`

***

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `raw`: `JsonValue`; `sessionId`: `string`; `state`: `"cancelled"` \| `"failed"` \| `"done"`; `turnId?`: `string`; `type`: `"work.ended"`; `workId`: `string`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### raw

`JsonValue` = `jsonValueSchema`

The harness's own report of the end, with its reason.

###### sessionId

`string` = `identifierSchema`

###### state

`"cancelled"` \| `"failed"` \| `"done"` = `...`

###### turnId?

`string` = `...`

###### type

`"work.ended"` = `...`

###### workId

`string` = `...`

***

###### Type Literal

\{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"completed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \}

###### at

`number` = `instantSchema`

###### cause?

\{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \} = `...`

Why the harness started this turn by itself, when it says so only at
the turn's end. A consumer takes whichever of this and
`turn.started.startedBy.cause` it sees first.

###### cause.what

`"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"` = `...`

###### cause.workId?

`string` = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### outcome

`"completed"` = `...`

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"turn.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"interrupted"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \}

###### at

`number` = `instantSchema`

###### cause?

\{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \} = `...`

Why the harness started this turn by itself, when it says so only at
the turn's end. A consumer takes whichever of this and
`turn.started.startedBy.cause` it sees first.

###### cause.what

`"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"` = `...`

###### cause.workId?

`string` = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### outcome

`"interrupted"` = `...`

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"turn.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"stopped"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \}

###### at

`number` = `instantSchema`

###### cause?

\{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \} = `...`

Why the harness started this turn by itself, when it says so only at
the turn's end. A consumer takes whichever of this and
`turn.started.startedBy.cause` it sees first.

###### cause.what

`"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"` = `...`

###### cause.workId?

`string` = `...`

###### cutOffAt?

`number` = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### outcome

`"stopped"` = `...`

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"turn.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `error`: `string`; `failure`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \}

###### at

`number` = `instantSchema`

###### cause?

\{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \} = `...`

Why the harness started this turn by itself, when it says so only at
the turn's end. A consumer takes whichever of this and
`turn.started.startedBy.cause` it sees first.

###### cause.what

`"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"` = `...`

###### cause.workId?

`string` = `...`

###### cutOffAt?

`number` = `...`

###### error

`string` = `...`

###### failure

\{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \} = `turnFailureSchema`

###### failure.capability?

[`FailureCapability`](../type-aliases/FailureCapability.md) = `...`

###### failure.delivery?

`"unknown"` = `...`

Hyper cannot say whether the message arrived. Do not send it as a new message; repeating with the same command id never delivers it twice.

###### failure.host?

\{ `arch`: `string`; `platform`: `string`; \} = `...`

###### failure.host.arch

`string` = `...`

###### failure.host.platform

`string` = `...`

###### failure.kind

`"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"` = `failureKindSchema`

###### failure.limit?

`string` = `...`

The harness's own name for the limit that refused the turn: the same
string as that window's `name` in `limits` events and `planLimits()`.
Absent when the harness named none.

###### failure.message

`string` = `...`

###### failure.model?

`string` = `...`

###### failure.provider?

`string` = `...`

###### failure.raw?

`JsonValue` = `...`

###### failure.refusal?

`"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"` = `...`

###### failure.resetsAt?

`number` \| `null` = `...`

When the harness says this limit resets. Null: the harness did not say.

###### failure.sessionId?

`string` = `...`

###### failure.turnId?

`string` = `...`

###### failure.vendorCode?

`string` \| `number` \| `null` = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### outcome

`"failed"` = `...`

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"turn.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `batchId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `messageId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `sessionId`: `string`; `steer`: `boolean`; `text`: `string`; `turnId?`: `string`; `type`: `"message.user"`; `unconfirmed?`: `true`; \}

###### at

`number` = `instantSchema`

###### batchId?

`string` = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### images?

(\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[] = `...`

###### itemId?

`string` = `...`

###### kind?

`"system"` \| `"assistant"` = `...`

###### messageId?

`string` = `...`

###### metadata?

`Record`\<`string`, `JsonValue`\> = `...`

###### sentBy?

\{ `clientId?`: `string`; `kind`: `"vendor"`; \} = `...`

###### sentBy.clientId?

`string` = `...`

###### sentBy.kind

`"vendor"` = `...`

###### sessionId

`string` = `identifierSchema`

###### steer

`boolean` = `...`

###### text

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"message.user"` = `...`

###### unconfirmed?

`true` = `...`

The message was sent, but its arrival has not been confirmed.

***

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `helperId`: `string`; `id`: `string`; `itemId?`: `string`; `name?`: `string`; `sessionId`: `string`; `toolCallId?`: `string`; `turnId?`: `string`; `type`: `"helper.started"`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### name?

`string` = `...`

###### sessionId

`string` = `identifierSchema`

###### toolCallId?

`string` = `...`

Names a tool call shown in the same turn, or is absent.

###### turnId?

`string` = `...`

###### type

`"helper.started"` = `...`

***

###### Type Literal

\{ `at`: `number`; `contextWindow`: \{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null`; `formatVersion`: `1`; `harnessOptions?`: `Readonly`\<`Record`\<`string`, `Readonly`\<`Record`\<`string`, `JsonValue`\>\>\>\>; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `previousContext`: \{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \} \| `null`; `sessionId`: `string`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; `turnId?`: `string`; `type`: `"session.selection"`; \}

###### at

`number` = `instantSchema`

###### contextWindow

\{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null` = `contextWindowSchema`

###### formatVersion

`1` = `...`

###### harnessOptions?

`Readonly`\<`Record`\<`string`, `Readonly`\<`Record`\<`string`, `JsonValue`\>\>\>\> = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### model

`string` = `...`

###### modelName?

\{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} = `...`

The model's name, filled by Hyper from the provider's mapping.

###### modelName.family

`string` \| `null` = `...`

###### modelName.id

`string` = `...`

###### modelName.maker

`string` = `...`

###### modelName.version

`string` \| `null` = `...`

###### previousContext

\{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \} \| `null` = `...`

###### sessionId

`string` = `identifierSchema`

###### settings

`Record`\<`string`, `string` \| `boolean`\> = `settingsSchema`

###### turnId?

`string` = `...`

###### type

`"session.selection"` = `...`

***

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `input`: `string`; `itemId?`: `string`; `kind`: `"host"`; `name`: `string`; `nativeName`: `string`; `sessionId`: `string`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.started"`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### input

`string` = `...`

###### itemId?

`string` = `...`

###### kind

`"host"` = `...`

###### name

`string` = `...`

###### nativeName

`string` = `...`

###### sessionId

`string` = `identifierSchema`

###### subject?

`string` = `...`

Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary.

###### toolCallId

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"tool.started"` = `...`

***

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `input`: `string`; `itemId?`: `string`; `kind`: `"other"` \| `"command"` \| `"file-change"` \| `"web-search"` \| `"mcp"`; `name`: `string`; `sessionId`: `string`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.started"`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### input

`string` = `...`

###### itemId?

`string` = `...`

###### kind

`"other"` \| `"command"` \| `"file-change"` \| `"web-search"` \| `"mcp"` = `toolKindSchema`

###### name

`string` = `...`

###### sessionId

`string` = `identifierSchema`

###### subject?

`string` = `...`

Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary.

###### toolCallId

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"tool.started"` = `...`

***

###### Type Literal

\{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `exitCode?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"completed"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \}

###### at

`number` = `instantSchema`

###### changes?

(\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[] = `...`

###### exitCode?

`number` = `exitCodeField`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### hits?

`object`[] = `...`

###### id

`string` = `identifierSchema`

###### images?

(\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[] = `...`

###### itemId?

`string` = `...`

###### output

`string` = `...`

###### page?

\{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \} = `...`

The page the harness or the tool's MCP server declared for this call.

###### resources?

`object`[] = `...`

###### resultMeta?

`JsonValue` = `...`

An MCP result's `_meta`, as the harness passed it.

###### sessionId

`string` = `identifierSchema`

###### status

`"completed"` = `...`

###### structured?

`JsonValue` = `...`

An MCP result's `structuredContent`, as the harness passed it.

###### subject?

`string` = `...`

Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary.

###### toolCallId

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"tool.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `exitCode?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"failed"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \}

###### at

`number` = `instantSchema`

###### changes?

(\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[] = `...`

###### exitCode?

`number` = `exitCodeField`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### hits?

`object`[] = `...`

###### id

`string` = `identifierSchema`

###### images?

(\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[] = `...`

###### itemId?

`string` = `...`

###### output

`string` = `...`

###### page?

\{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \} = `...`

The page the harness or the tool's MCP server declared for this call.

###### resources?

`object`[] = `...`

###### resultMeta?

`JsonValue` = `...`

An MCP result's `_meta`, as the harness passed it.

###### sessionId

`string` = `identifierSchema`

###### status

`"failed"` = `...`

###### structured?

`JsonValue` = `...`

An MCP result's `structuredContent`, as the harness passed it.

###### subject?

`string` = `...`

Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary.

###### toolCallId

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"tool.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"stopped"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \}

###### at

`number` = `instantSchema`

###### changes?

(\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[] = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### hits?

`object`[] = `...`

###### id

`string` = `identifierSchema`

###### images?

(\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[] = `...`

###### itemId?

`string` = `...`

###### output

`string` = `...`

###### page?

\{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \} = `...`

The page the harness or the tool's MCP server declared for this call.

###### resources?

`object`[] = `...`

###### resultMeta?

`JsonValue` = `...`

An MCP result's `_meta`, as the harness passed it.

###### sessionId

`string` = `identifierSchema`

###### status

`"stopped"` = `...`

###### structured?

`JsonValue` = `...`

An MCP result's `structuredContent`, as the harness passed it.

###### subject?

`string` = `...`

Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary.

###### toolCallId

`string` = `...`

###### turnId?

`string` = `...`

###### type

`"tool.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `error`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \}

###### at

`number` = `instantSchema`

###### cause?

\{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \} = `...`

Why the harness started this turn by itself, when it says so only at
the turn's end. A consumer takes whichever of this and
`turn.started.startedBy.cause` it sees first.

###### cause.what

`"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"` = `...`

###### cause.workId?

`string` = `...`

###### cutOffAt?

`number` = `...`

###### error

`string` = `...`

###### failure?

\{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \} = `...`

###### failure.capability?

[`FailureCapability`](../type-aliases/FailureCapability.md) = `...`

###### failure.delivery?

`"unknown"` = `...`

Hyper cannot say whether the message arrived. Do not send it as a new message; repeating with the same command id never delivers it twice.

###### failure.host?

\{ `arch`: `string`; `platform`: `string`; \} = `...`

###### failure.host.arch

`string` = `...`

###### failure.host.platform

`string` = `...`

###### failure.kind

`"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"` = `...`

###### failure.limit?

`string` = `...`

The harness's own name for the limit that refused the turn: the same
string as that window's `name` in `limits` events and `planLimits()`.
Absent when the harness named none.

###### failure.message

`string` = `...`

###### failure.model?

`string` = `...`

###### failure.provider?

`string` = `...`

###### failure.raw?

`JsonValue` = `...`

###### failure.refusal?

`"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"` = `...`

###### failure.resetsAt?

`number` \| `null` = `...`

When the harness says this limit resets. Null: the harness did not say.

###### failure.sessionId?

`string` = `...`

###### failure.turnId?

`string` = `...`

###### failure.vendorCode?

`string` \| `number` \| `null` = `...`

###### formatVersion

`1` = `...`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### itemId?

`string` = `...`

###### outcome

`"failed"` = `...`

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"turn.completed"` = `...`

***

###### Type Literal

\{ `at`: `number`; `formatVersion`: `1`; `frame`: `JsonValue`; `helperId?`: `string`; `id`: `string`; `issue?`: `string`; `itemId?`: `string`; `label?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"raw"`; \}

###### at

`number` = `instantSchema`

###### formatVersion

`1` = `...`

###### frame

`JsonValue` = `jsonValueSchema`

###### helperId?

`string` = `...`

###### id

`string` = `identifierSchema`

###### issue?

`string` = `...`

Why Hyper could not read this entry from saved history.

###### itemId?

`string` = `...`

###### label?

`string` = `...`

A vendor-neutral name for the frame, set by the provider that wrote it.

###### sessionId

`string` = `identifierSchema`

###### turnId?

`string` = `...`

###### type

`"raw"` = `...`

#### Returns

`boolean`

### sameProviderMessage

> **sameProviderMessage**: `string`

What a switch to the provider the session is already on is refused
with. A caller tells it by the failure's `already-on-provider` refusal,
never by these words.

### schema

> **schema**: `object`

#### schema.built

> **built**: `ZodObject`\<\{ `included`: `ZodArray`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; `mode`: `ZodEnum`\<\{ `delta`: `"delta"`; `full`: `"full"`; \}\>; `omitted`: `ZodArray`\<`ZodUnion`\<readonly \[`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>, `ZodTemplateLiteral`\<`` `${string & $brand<(...)>}.you` ``\>, `ZodTemplateLiteral`\<`` `${string & $brand<(...)>}.agent` ``\>, `ZodTemplateLiteral`\<`` `${string & $brand<(...)>}.tool.${string}` ``\>\]\>\>; `turns`: `ZodObject`\<\{ `first`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; `last`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; \}, `$strip`\>; \}, `$strip`\> = `handoffBuiltSchema`

#### schema.delivery

> **delivery**: `ZodDiscriminatedUnion`\<\[`ZodObject`\<\{ `state`: `ZodLiteral`\<`"delivered"`\>; \}, `$strip`\>, `ZodObject`\<\{ `failure`: `ZodString`; `state`: `ZodLiteral`\<`"pending"`\>; \}, `$strip`\>\], `"state"`\> = `handoffDeliverySchema`

#### schema.mode

> **mode**: `ZodEnum`\<\{ `delta`: `"delta"`; `full`: `"full"`; \}\> = `handoffModeSchema`

#### schema.plan

> **plan**: `ZodObject`\<\{ `fromTurn`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; `mode`: `ZodEnum`\<\{ `delta`: `"delta"`; `full`: `"full"`; \}\>; `targetWindow`: `ZodNullable`\<`ZodNumber`\>; `throughEventId`: `ZodString`; `toTurn`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; \}, `$strip`\> = `planSchema`

#### schema.result

> **result**: `ZodObject`\<\{ `estimatedTokens`: `ZodNumber`; `failure`: `ZodOptional`\<`ZodObject`\<\{ `capability`: `ZodOptional`\<`ZodCustom`\<[`FailureCapability`](../type-aliases/FailureCapability.md), [`FailureCapability`](../type-aliases/FailureCapability.md)\>\>; `delivery`: `ZodOptional`\<`ZodLiteral`\<`"unknown"`\>\>; `host`: `ZodOptional`\<`ZodObject`\<\{ `arch`: `ZodString`; `platform`: `ZodString`; \}, `$strip`\>\>; `kind`: `ZodEnum`\<\{ `already-running`: `"already-running"`; `cancelled`: `"cancelled"`; `context-too-long`: `"context-too-long"`; `conversation-missing`: `"conversation-missing"`; `hyper-unavailable`: `"hyper-unavailable"`; `invalid-request`: `"invalid-request"`; `limit-reached`: `"limit-reached"`; `model-unavailable`: `"model-unavailable"`; `not-installed`: `"not-installed"`; `other`: `"other"`; `provider-unavailable`: `"provider-unavailable"`; `sequence-capacity`: `"sequence-capacity"`; `session-not-found`: `"session-not-found"`; `signed-out`: `"signed-out"`; `store-migration-failed`: `"store-migration-failed"`; `unauthorized`: `"unauthorized"`; `unsupported-by-provider`: `"unsupported-by-provider"`; `version-too-old`: `"version-too-old"`; \}\>; `limit`: `ZodOptional`\<`ZodString`\>; `message`: `ZodString`; `model`: `ZodOptional`\<`ZodString`\>; `provider`: `ZodOptional`\<`ZodString`\>; `raw`: `ZodOptional`\<`ZodType`\<`JsonValue`, `unknown`, `$ZodTypeInternals`\<`JsonValue`, `unknown`\>\>\>; `refusal`: `ZodCatch`\<`ZodOptional`\<`ZodEnum`\<\{ `already-on-provider`: ...; `command-id-conflict`: ...; `turn-running`: ...; \}\>\>\>; `resetsAt`: `ZodOptional`\<`ZodNullable`\<`ZodNumber`\>\>; `sessionId`: `ZodOptional`\<`ZodString`\>; `turnId`: `ZodOptional`\<`ZodString`\>; `vendorCode`: `ZodOptional`\<`ZodNullable`\<`ZodUnion`\<readonly \[..., ...\]\>\>\>; \}, `$strip`\>\>; `included`: `ZodArray`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; `mode`: `ZodEnum`\<\{ `delta`: `"delta"`; `full`: `"full"`; \}\>; `omitted`: `ZodArray`\<`ZodUnion`\<readonly \[`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>, `ZodTemplateLiteral`\<`` `${string & $brand<(...)>}.you` ``\>, `ZodTemplateLiteral`\<`` `${string & $brand<(...)>}.agent` ``\>, `ZodTemplateLiteral`\<`` `${string & $brand<(...)>}.tool.${string}` ``\>\]\>\>; `reason`: `ZodOptional`\<`ZodString`\>; `summary`: `ZodOptional`\<`ZodNullable`\<`ZodString`\>\>; `text`: `ZodString`; `throughEventId`: `ZodString`; `turns`: `ZodObject`\<\{ `first`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; `last`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; \}, `$strip`\>; \}, `$strip`\> = `resultSchema`

#### schema.switched

> **switched**: `ZodObject`\<\{ `bindingId`: `ZodString`; `delivery`: `ZodDiscriminatedUnion`\<\[`ZodObject`\<\{ `state`: `ZodLiteral`\<`"delivered"`\>; \}, `$strip`\>, `ZodObject`\<\{ `failure`: `ZodString`; `state`: `ZodLiteral`\<`"pending"`\>; \}, `$strip`\>\], `"state"`\>; `mode`: `ZodEnum`\<\{ `delta`: `"delta"`; `full`: `"full"`; \}\>; `resumed`: `ZodBoolean`; `selection`: `ZodObject`\<\{ `model`: `ZodString`; `settings`: `ZodRecord`\<`ZodString`, `ZodUnion`\<readonly \[`ZodString`, `ZodBoolean`\]\>\>; \}, `$strip`\>; \}, `$strip`\> = `switchResultSchema`

#### schema.template

> **template**: `ZodUnknown`

#### schema.turns

> **turns**: `ZodObject`\<\{ `first`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; `last`: `ZodNullable`\<`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>\>; \}, `$strip`\> = `handoffTurnsSchema`

### staleMessage

> **staleMessage**: `string`

What a switch whose handoff is out of date is refused with.

### through

> **through**: (`entries`) => `string` \| `undefined`

The id of the last entry a handoff built from `entries` depends on. A
switch whose `throughEventId` is not this is stale.

#### Parameters

##### entries

readonly (\{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `mode?`: `"full"` \| `"delta"`; `sessionId`: `string`; `switchEntryId`: `string`; `turnId?`: `string`; `turnStartedId`: `string`; `type`: `"session.handoff"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `questionId`: `string`; `questions`: \[\{ `allowsText`: `boolean`; `header?`: `string`; `id`: `string`; `multiSelect`: `boolean`; `options`: `object`[]; `secret?`: `true`; `text`: `string`; \}, `...{ allowsText: boolean; header?: string; id: string; multiSelect: boolean; options: { description?: string; label: string; preview?: string }[]; secret?: true; text: string }[]`\]; `request`: `JsonValue`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"question"`; \} \| \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `outcome?`: `undefined`; `questionId`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"question.answered"`; \} \| \{ `answers`: `Record`\<`string`, `never`\>; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `outcome`: `"declined"`; `questionId`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"question.answered"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `blocking?`: `false`; `choices`: [`ApprovalChoice`](../type-aliases/ApprovalChoice.md)[]; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `reason?`: `string`; `request?`: `JsonValue`; `sessionId`: `string`; `subject`: \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}; `toolCallId?`: `string`; `turnId?`: `string`; `type`: `"approval.requested"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `by`: `"stop"` \| `"choice"` \| `"turn-end"`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"cancelled"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `responseGiven?`: `true`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"approved"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `outcome`: `"declined"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"responded"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"disconnected"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"withdrawn"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"approval.resolved"`; \} \| \{ `approvalId`: `string`; `at`: `number`; `choiceId?`: `string`; `command`: `"approve"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `note?`: `string`; `response?`: `JsonValue`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `queue?`: `boolean`; `sessionId`: `string`; `state`: `"intent"`; `text`: `string`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `formatVersion`: `1`; `goal`: \{ `action`: `"set"`; `objective`: `string`; `tokenBudget?`: `number`; \} \| \{ `action`: `"pause"`; \} \| \{ `action`: `"resume"`; \} \| \{ `action`: `"clear"`; \}; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `answers`: `Record`\<`string`, \{ `options`: \[`string`, `...string[]`\]; `text?`: `string`; \} \| \{ `options?`: `undefined`; `text`: `string`; \}\>; `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `questionId`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `questionId`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `digest`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `digest`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `digest`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `state`: `"intent"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"stopped"` \| `"idle"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"stop"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"idle"` \| `"released"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"release-queue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"started"` \| `"handed-over"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"continue"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `goal`: \{ `objective`: `string`; `raw`: `JsonValue`; `secondsUsed?`: `number`; `status`: `"complete"` \| `"active"` \| `"paused"` \| `"halted"`; `tokenBudget?`: `number`; `tokensUsed?`: `number`; `vendorStatus`: `string`; \} \| `null`; `turnId`: `string` \| `null`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"goal"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: `"answered"` \| `"queued"` \| `"started"` \| `"steered"` \| `"handed-over"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"send"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"approve"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `outcome`: `"unknown"` \| `"cancelled"` \| `"declined"` \| `"approved"` \| `"responded"` \| `"disconnected"` \| `"withdrawn"`; `result`: `"unknown"` \| `"cancelled"` \| `"answered"` \| `"disconnected"` \| `"withdrawn"`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"approve"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"approve"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `outcome`: `"answered"` \| `"declined"`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"answer"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `outcome`: `"answered"` \| `"declined"`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"decline"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `compactionId`: `string`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"summarize"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `restorationId`: `string`; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"restore"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome?`: `undefined`; `result?`: \{ `bindingId`: `string`; `delivery`: \{ `state`: `"delivered"`; \} \| \{ `failure`: `string`; `state`: `"pending"`; \}; `mode`: `"full"` \| `"delta"`; `resumed`: `boolean`; `selection`: \{ `model`: `string`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; \}; \}; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `cause?`: `JsonValue`; `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `command`: `"switch"`; `commandId`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"unknown"`; `sessionId`: `string`; `state`: `"settled"`; `turnId?`: `string`; `type`: `"command"`; \} \| \{ `at`: `number`; `folder`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `sessionId`: `string`; `settings?`: `Record`\<`string`, `string` \| `boolean`\>; `turnId?`: `string`; `type`: `"session.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `from`: \{ `bindingId`: `string`; `ephemeral`: `boolean`; `sessionId`: `string`; `throughTurn`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"session.forked"`; \} \| \{ `at`: `number`; `byModel?`: `object`[]; `context`: \{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \}; `cost`: \{ `source`: `"vendor"` \| `"estimate"`; `usd`: `number`; \} \| `null`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string` \| `null`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \} \| `null`; `sessionId`: `string`; `tokens`: \{ `cacheCreation`: `number` \| `null`; `cacheCreationExtended?`: `number` \| `null`; `cachedRead`: `number` \| `null`; `input`: `number` \| `null`; `output`: `number` \| `null`; `reasoning`: `number` \| `null`; `total`: `number` \| `null`; \}; `turnId`: `string`; `type`: `"usage"`; \} \| \{ `at`: `number`; `collapsedEventIds`: `string`[]; `collapsedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `collapsedTurns`: \{ `from`: `string` & `$brand`\<`"TurnId"`\>; `to`: `string` & `$brand`\<`"TurnId"`\>; \}; `compactionId`: `string`; `composedText`: `string`; `direction`: `"up"` \| `"down"`; `filesChanged`: `string`[]; `formatVersion`: `1`; `fromBindingId`: `string`; `handoff`: `string`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `nativePrefix`: `boolean`; `pivotTurn`: `string` & `$brand`\<`"TurnId"`\>; `sessionId`: `string`; `summary`: `string`; `summaryUsage?`: \{ `provider`: `string`; `records`: `object`[]; \}; `toBindingId`: `string`; `transcriptPath`: `string` \| `null`; `turnId?`: `string`; `type`: `"session.compacted"`; `userMessages`: `object`[]; \} \| \{ `at`: `number`; `attemptId`: `string`; `commandId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `trigger?`: `"auto"` \| `"manual"`; `turnId`: `string` \| `null`; `type`: `"compaction.started"`; \} \| \{ `at`: `number`; `attemptId`: `string`; `by?`: `"stop"`; `commandId?`: `string`; `durationMs?`: `number`; `fallback?`: `true`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string` \| `null`; `outcome`: `"cancelled"` \| `"failed"` \| `"completed"` \| `"interrupted"`; `refusal?`: `"turn-running"`; `sessionId`: `string`; `summary?`: `string`; `tokensAfter?`: `number`; `tokensBefore?`: `number`; `trigger?`: `"auto"` \| `"manual"`; `turnId`: `string` \| `null`; `type`: `"compaction.finished"`; \} \| \{ `at`: `number`; `discardedEventIds`: `string`[]; `discardedTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `discardedTurns`: \{ `from`: `string` & `$brand`\<`"TurnId"`\>; `to`: `string` & `$brand`\<`"TurnId"`\>; \}; `formatVersion`: `1`; `fromBindingId`: `string`; `handoff`: `string` \| `null`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `keptTurnIds`: (`string` & `$brand`\<`"TurnId"`\>)[]; `nativePrefix`: `boolean`; `pivotTurn`: `string` & `$brand`\<`"TurnId"`\>; `restorationId`: `string`; `restoredMessageText`: `string`; `sessionId`: `string`; `toBindingId`: `string`; `turnId?`: `string`; `type`: `"session.restored"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `fromBindingId`: `string`; `handoff`: `string` \| `null`; `helperId?`: `string`; `hostTools`: `string`[]; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `toBindingId`: `string`; `turnId?`: `string`; `type`: `"session.rebound"`; \} \| \{ `at`: `number`; `attachments`: `object`[]; `deliveredWithContext?`: `boolean`; `estimatedTokens?`: `number`; `forkSummary`: `"failed"` \| `"unavailable"` \| `"unsupported"` \| `"used"`; `formatVersion`: `1`; `from`: \{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `seenThrough`: `string` \| `null`; \}; `handoff`: `string`; `helperId?`: `string`; `id`: `string`; `included?`: (`string` & `$brand`\<`"TurnId"`\>)[]; `itemId?`: `string`; `mode`: `"full"` \| `"delta"`; `omitted?`: (`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<(...)>}.you` `` \| `` `${string & $brand<(...)>}.agent` `` \| `` `${string & $brand<(...)>}.tool.${string}` ``)[]; `sessionId`: `string`; `to`: \{ `bindingId`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `provider`: `string`; `resumed`: `boolean`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; \}; `turnId?`: `string`; `turns`: \{ `first`: `string` & `$brand`\<`"TurnId"`\> \| `null`; `last`: `string` & `$brand`\<`"TurnId"`\> \| `null`; \}; `type`: `"session.switched"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `since`: `number`; `state`: `"failed"` \| `"idle"` \| `"working"` \| `"waiting"`; `turnId?`: `string`; `type`: `"session.state"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"work.changed"`; `work`: \{ `command?`: `string`; `createdInTurn?`: `string`; `exitCode?`: `number`; `helperId?`: `string`; `kind`: `"task"`; `outputPath?`: `string`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `what`: `"other"` \| `"command"` \| `"agent"` \| `"monitor"`; `workId`: `string`; \} \| \{ `createdInTurn?`: `string`; `expiresAt?`: `number`; `kind`: `"schedule"`; `lastAt?`: `number`; `nextAt?`: `number`; `prompt?`: `string`; `raw`: `JsonValue`; `runs?`: `number`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `title?`: `string`; `toolCallId?`: `string`; `when?`: \{ `afterMs?`: `number`; `at?`: `number`; `kind`: `"once"`; \} \| \{ `intervalMs`: `number`; `kind`: `"every"`; \} \| \{ `expression`: `string`; `kind`: `"cron"`; \}; `workId`: `string`; \} \| \{ `createdInTurn?`: `string`; `kind`: `"queued"`; `position?`: `number`; `raw`: `JsonValue`; `state`: `"cancelled"` \| `"failed"` \| `"done"` \| `"running"` \| `"pending"`; `text`: `string`; `title?`: `string`; `toolCallId?`: `string`; `workId`: `string`; \}; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `raw`: `JsonValue`; `sessionId`: `string`; `state`: `"cancelled"` \| `"failed"` \| `"done"`; `turnId?`: `string`; `type`: `"work.ended"`; `workId`: `string`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `startedBy?`: \{ `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `kind`: `"vendor"`; \} \| \{ `kind`: `"continue"`; `turnId`: `string`; \}; `turnId?`: `string`; `type`: `"turn.started"`; \} \| \{ `at`: `number`; `commandId`: `string`; `evidence`: `JsonValue`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId`: `string`; `type`: `"turn.confirmed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"completed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"interrupted"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"stopped"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `error`: `string`; `failure`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `batchId?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `messageId?`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `sentBy?`: \{ `clientId?`: `string`; `kind`: `"vendor"`; \}; `sessionId`: `string`; `steer`: `boolean`; `text`: `string`; `turnId?`: `string`; `type`: `"message.user"`; `unconfirmed?`: `true`; \} \| \{ `actNow?`: `true`; `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `images?`: (\{ `mediaType?`: `string`; `path`: `string`; \} \| \{ `data`: `string`; `mediaType`: `string`; \})[]; `itemId?`: `string`; `kind?`: `"system"` \| `"assistant"`; `messageId`: `string`; `metadata?`: `Record`\<`string`, `JsonValue`\>; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"message.queued"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `outcome`: `"delivered"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.resolved"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `outcome`: `"failed"`; `reason`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.resolved"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `outcome`: `"unknown"`; `reason`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.resolved"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId`: `string`; `id`: `string`; `itemId?`: `string`; `name?`: `string`; `sessionId`: `string`; `toolCallId?`: `string`; `turnId?`: `string`; `type`: `"helper.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"` \| `"stopped"` \| `"completed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"helper.completed"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string`; `retrying`: `boolean`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"error"`; \} \| \{ `at`: `number`; `errors?`: `string`[]; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `kind?`: `"turn-summary"` \| `"conversation-summary"` \| `"goal-not-met"`; `message`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"notice"`; `vendorKind?`: `string`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `goal`: \{ `objective`: `string`; `raw`: `JsonValue`; `secondsUsed?`: `number`; `status`: `"complete"` \| `"active"` \| `"paused"` \| `"halted"`; `tokenBudget?`: `number`; `tokensUsed?`: `number`; `vendorStatus`: `string`; \}; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId`: `string` \| `null`; `type`: `"goal.updated"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"goal.cleared"`; \} \| \{ `at`: `number`; `diff`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId`: `string`; `type`: `"turn.diff"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `method`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"diagnostic.unmapped"`; \} \| \{ `at`: `number`; `contextWindow`: \{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null`; `formatVersion`: `1`; `harnessOptions?`: `Readonly`\<`Record`\<`string`, `Readonly`\<`Record`\<`string`, `JsonValue`\>\>\>\>; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `model`: `string`; `modelName?`: \{ `family`: `string` \| `null`; `id`: `string`; `maker`: `string`; `version`: `string` \| `null`; \}; `previousContext`: \{ `limit`: `number` \| `null`; `used`: `number` \| `null`; \} \| `null`; `sessionId`: `string`; `settings`: `Record`\<`string`, `string` \| `boolean`\>; `turnId?`: `string`; `type`: `"session.selection"`; \} \| \{ `at`: `number`; `credits`: \{ `available`: `boolean` \| `null`; `balance`: `string` \| `null`; `fetchedAt`: `number` \| `null`; `unlimited`: `boolean` \| `null`; \} \| `null`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `plan`: `string` \| `null`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"limits"`; `windows`: `object`[]; \} \| \{ `at`: `number`; `explanation?`: `string`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `planId`: `string`; `role?`: `"steps"` \| `"todos"` \| `"prose"` \| `"acp"`; `sessionId`: `string`; `state`: `"snapshot"`; `steps?`: `object`[]; `text?`: `string`; `turnId?`: `string`; `type`: `"plan"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `planId`: `string`; `role?`: `"steps"` \| `"todos"` \| `"prose"` \| `"acp"`; `sessionId`: `string`; `state`: `"cleared"`; `turnId?`: `string`; `type`: `"plan"`; \} \| \{ `at`: `number`; `delivery?`: `"async"`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `label?`: `"commentary"` \| `"partial_answer"` \| `"final_answer"`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"text.delta"`; \} \| \{ `at`: `number`; `citations?`: (\{ `cited?`: `string`; `note?`: `string`; `title?`: `string`; `url`: `string`; \} \| \{ `cited?`: `string`; `lineEnd?`: `number`; `lineStart?`: `number`; `note?`: `string`; `path`: `string`; `title?`: `string`; \} \| \{ `cited`: `string`; `title?`: `string`; \})[]; `delivery?`: `"async"`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `label?`: `"commentary"` \| `"partial_answer"` \| `"final_answer"`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"text.completed"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"reasoning.delta"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `text`: `string`; `turnId?`: `string`; `type`: `"reasoning.completed"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `input`: `string`; `itemId?`: `string`; `kind`: `"host"`; `name`: `string`; `nativeName`: `string`; `sessionId`: `string`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `input`: `string`; `itemId?`: `string`; `kind`: `"other"` \| `"command"` \| `"file-change"` \| `"web-search"` \| `"mcp"`; `name`: `string`; `sessionId`: `string`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.started"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `text`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.output"`; \} \| \{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `exitCode?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"completed"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \} \| \{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `exitCode?`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"failed"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \} \| \{ `at`: `number`; `changes?`: (\{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"add"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"delete"`; `path`: `string`; \} \| \{ `additions?`: `number`; `after?`: `string`; `before?`: `string`; `deletions?`: `number`; `diff?`: `string`; `kind`: `"update"`; `moveTo?`: `string`; `path`: `string`; \})[]; `formatVersion`: `1`; `helperId?`: `string`; `hits?`: `object`[]; `id`: `string`; `images?`: (\{ `data?`: `string`; `mediaType?`: `string`; `path`: `string`; `prompt?`: `string`; `url?`: `string`; \} \| \{ `data?`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url`: `string`; \} \| \{ `data`: `string`; `mediaType?`: `string`; `path?`: `string`; `prompt?`: `string`; `url?`: `string`; \})[]; `itemId?`: `string`; `output`: `string`; `page?`: \{ `declaration?`: `JsonValue`; `display?`: `"inline"` \| `"fullscreen"`; `kind`: `"resource"`; `server`: `string`; `tool`: `string`; `uri`: `string`; \} \| \{ `kind`: `"link"`; `title?`: `string`; `url`: `string`; \}; `resources?`: `object`[]; `resultMeta?`: `JsonValue`; `sessionId`: `string`; `status`: `"stopped"`; `structured?`: `JsonValue`; `subject?`: `string`; `toolCallId`: `string`; `turnId?`: `string`; `type`: `"tool.completed"`; \} \| \{ `at`: `number`; `cause?`: \{ `what`: `"other"` \| `"queued"` \| `"goal"` \| `"monitor"` \| `"schedule"` \| `"task-done"` \| `"helper-done"`; `workId?`: `string`; \}; `cutOffAt?`: `number`; `error`: `string`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `outcome`: `"failed"`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"turn.completed"`; \} \| \{ `at`: `number`; `failure?`: \{ `capability?`: [`FailureCapability`](../type-aliases/FailureCapability.md); `delivery?`: `"unknown"`; `host?`: \{ `arch`: `string`; `platform`: `string`; \}; `kind`: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"store-migration-failed"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"`; `limit?`: `string`; `message`: `string`; `model?`: `string`; `provider?`: `string`; `raw?`: `JsonValue`; `refusal?`: `"already-on-provider"` \| `"command-id-conflict"` \| `"turn-running"`; `resetsAt?`: `number` \| `null`; `sessionId?`: `string`; `turnId?`: `string`; `vendorCode?`: `string` \| `number` \| `null`; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `message`: `string`; `retrying`: `boolean`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"error"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `frame`: `JsonValue`; `helperId?`: `string`; `id`: `string`; `issue?`: `string`; `itemId?`: `string`; `label?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"raw"`; \} \| \{ `at`: `number`; `batch?`: \{ `commandId`: `string`; `messageIds`: `string`[]; \}; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `messageId`: `string`; `refusalCode?`: `string`; `sessionId`: `string`; `state`: `"handed-over"` \| `"missed"`; `turnId?`: `string`; `type`: `"message.handover"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.held"`; \} \| \{ `at`: `number`; `formatVersion`: `1`; `helperId?`: `string`; `id`: `string`; `itemId?`: `string`; `sessionId`: `string`; `turnId?`: `string`; `type`: `"message.released"`; \})[]

#### Returns

`string` \| `undefined`
