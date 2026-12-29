[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / PlanId

# Variable: PlanId

> `const` **PlanId**: `object`

The plan id: the one place that mints plan ids and reads their role.
Every mapper mints through it, so two lanes never disagree about a role.
A vendor plan id is wrapped, not copied: `vendorId` makes the id
distinct per vendor plan while the role stays the thread's, so a new
vendor plan supersedes the previous one of that role.

## Type Declaration

### acp

> **acp**: (`sessionId`, `helperId`, `vendorId?`) => `` `hyper:plan:${string}` ``

#### Parameters

##### sessionId

`string`

##### helperId

`string` \| `null`

##### vendorId?

`string`

#### Returns

`` `hyper:plan:${string}` ``

### parse

> **parse**: (`raw`) => [`ParsedPlanId`](../type-aliases/ParsedPlanId.md)

#### Parameters

##### raw

`string`

#### Returns

[`ParsedPlanId`](../type-aliases/ParsedPlanId.md)

### prose

> **prose**: (`sessionId`, `helperId`, `vendorId?`) => `` `hyper:prose:${string}:${string}` ``

#### Parameters

##### sessionId

`string`

##### helperId

`string` \| `null`

##### vendorId?

`string`

#### Returns

`` `hyper:prose:${string}:${string}` ``

### role

> **role**: (`planId`) => `PlanRole`

The role of a plan id: a minted id's prefix plus its scope, ignoring
any vendor part. Any other id stands alone.

#### Parameters

##### planId

`string`

#### Returns

`PlanRole`

### roleOf

> **roleOf**: (`planId`) => `"steps"` \| `"todos"` \| `"prose"` \| `"acp"` \| `undefined`

#### Parameters

##### planId

`string`

#### Returns

`"steps"` \| `"todos"` \| `"prose"` \| `"acp"` \| `undefined`

### steps

> **steps**: (`sessionId`, `helperId`) => `` `hyper:steps:${string}` ``

#### Parameters

##### sessionId

`string`

##### helperId

`string` \| `null`

#### Returns

`` `hyper:steps:${string}` ``

### todos

> **todos**: (`sessionId`, `helperId`) => `` `hyper:todos:${string}:${string}` ``

#### Parameters

##### sessionId

`string`

##### helperId

`string` \| `null`

#### Returns

`` `hyper:todos:${string}:${string}` ``
