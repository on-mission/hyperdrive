[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SessionView

# Type Alias: SessionView

> **SessionView** = `object`

A session's current state.

## Properties

### activeTurnId

> **activeTurnId**: `string` \| `null`

***

### appendSystemPrompt

> **appendSystemPrompt**: `string` \| `null`

***

### catchingUp?

> `optional` **catchingUp?**: `true`

***

### failure

> **failure**: \{ `code`: `string`; `message`: `string`; `options`: `"restart-agent"`[]; \} \| `null`

Why the session's agent can't be driven now, and what the consumer may do
about it (`restart-agent`: call restartAgent); null when it can.

***

### folder

> **folder**: `string`

***

### forkedFrom?

> `optional` **forkedFrom?**: `object`

#### bindingId

> **bindingId**: `string` = `identifierSchema`

#### ephemeral

> **ephemeral**: `boolean`

Whether the vendor keeps the forked session only while its process
runs. Such a session does not outlive the manager that made it.

#### epoch?

> `optional` **epoch?**: `string`

The source head at a latest fork without copied history.

#### sessionId

> **sessionId**: `string` = `identifierSchema`

#### through?

> `optional` **through?**: `number`

#### throughTurn

> **throughTurn**: `string` & `$brand`\<`"TurnId"`\> \| `null`

***

### goal?

> `optional` **goal?**: \{ `objective`: `string`; `raw`: `JsonValue`; `secondsUsed?`: `number`; `status`: `"active"` \| `"paused"` \| `"halted"` \| `"complete"`; `tokenBudget?`: `number`; `tokensUsed?`: `number`; `vendorStatus`: `string`; \} \| `null`

The goal the harness last reported for this conversation, null when it
reported none or cleared it. Absent for a provider that reports no goal
state (`support.goals` false, or its `state` false).

***

### harnessOptions?

> `optional` **harnessOptions?**: `Readonly`\<`Record`\<`string`, `Readonly`\<`Record`\<`string`, `JsonValue`\>\>\>\>

***

### hostTools

> **hostTools**: `string`[]

***

### lastEntryId?

> `optional` **lastEntryId?**: `string` \| `null`

***

### mcpServers

> **mcpServers**: `object`[]

#### args

> **args**: `string`[]

#### command

> **command**: `string`

#### env

> **env**: `Record`\<`string`, `string`\> \| `null`

#### name

> **name**: `string` = `identifierSchema`

***

### model

> **model**: `string`

***

### modelName

> **modelName**: `object` = `namedModelSchema`

#### family

> **family**: `string` \| `null`

#### id

> **id**: `string`

#### maker

> **maker**: `string`

#### version

> **version**: `string` \| `null`

***

### openApprovalIds

> **openApprovalIds**: `string`[]

***

### openNonBlockingApprovalIds

> **openNonBlockingApprovalIds**: `string`[]

Open approvals the harness does not wait on (`blocking: false`).

***

### pastVendorSessionIds

> **pastVendorSessionIds**: `string`[]

***

### pendingQuestionId

> **pendingQuestionId**: `string` \| `null`

***

### process

> **process**: \{ `bootId?`: `undefined`; `created?`: `undefined`; `pid`: `number`; `startedAt`: `number`; `startTicks?`: `undefined`; \} \| \{ `bootId`: `string`; `created?`: `undefined`; `pid`: `number`; `startedAt?`: `undefined`; `startTicks`: `number`; \} \| \{ `bootId?`: `undefined`; `created`: `string`; `pid`: `number`; `startedAt?`: `undefined`; `startTicks?`: `undefined`; \} \| `null`

***

### provider

> **provider**: `string` = `identifierSchema`

***

### providerState

> **providerState**: `JsonValue`

***

### queueHold

> **queueHold**: `"stopped"` \| `"opened"` \| `null`

***

### sessionId

> **sessionId**: `string` = `identifierSchema`

***

### settings

> **settings**: `Record`\<`string`, `string` \| `boolean`\> = `settingsSchema`

***

### since

> **since**: `number` = `instantSchema`

***

### state

> **state**: `"failed"` \| `"idle"` \| `"working"` \| `"waiting"` = `sessionStateNameSchema`

***

### vendorSessionId

> **vendorSessionId**: `string` \| `null`

***

### vendorTools

> **vendorTools**: `object`

#### helpers

> **helpers**: `"leave"` \| `"off"`

#### memory?

> `optional` **memory?**: `"leave"` \| `"off"`

#### questions

> **questions**: `"leave"` \| `"off"`
