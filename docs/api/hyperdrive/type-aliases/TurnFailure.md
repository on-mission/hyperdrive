[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / TurnFailure

# Type Alias: TurnFailure

> **TurnFailure** = `object`

**`Use Declared Type`**

Why a turn failed.

## Properties

### exited

> **exited**: (`exit`, `provider`) => `object`

A vendor process that exited mid-turn, as Node reports it (`exit` gives
a status or a signal): `signal <NAME>` when killed by a signal, else
`exit <n>` (including `exit 0`). Whether Hyper caused the exit, and how
long to wait to confirm it, stay with each provider.

#### Parameters

##### exit

###### signal

`Signals` \| `null`

###### status

`number` \| `null`

##### provider

`string`

#### Returns

##### capability?

> `optional` **capability?**: [`FailureCapability`](FailureCapability.md)

##### delivery?

> `optional` **delivery?**: `"unknown"`

Hyper cannot say whether the message arrived. Do not send it as a new message; repeating with the same command id never delivers it twice.

##### host?

> `optional` **host?**: `object`

###### host.arch

> **arch**: `string`

###### host.platform

> **platform**: `string`

##### kind

> **kind**: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"` = `failureKindSchema`

##### limit?

> `optional` **limit?**: `string`

The harness's own name for the limit that refused the turn: the same
string as that window's `name` in `limits` events and `planLimits()`.
Absent when the harness named none.

##### message

> **message**: `string`

##### model?

> `optional` **model?**: `string`

##### provider?

> `optional` **provider?**: `string`

##### raw?

> `optional` **raw?**: `JsonValue`

##### refusal?

> `optional` **refusal?**: `"already-on-provider"` \| `"command-id-conflict"` \| `"restart-required"` \| `"stale-handoff"` \| `"fork-index-not-ready"` \| `"turn-running"`

##### resetsAt?

> `optional` **resetsAt?**: `number` \| `null`

When the harness says this limit resets. Null: the harness did not say.

##### sessionId?

> `optional` **sessionId?**: `string`

##### turnId?

> `optional` **turnId?**: `string`

##### vendorCode?

> `optional` **vendorCode?**: `string` \| `number` \| `null`

***

### other

> **other**: (`message`) => `object`

#### Parameters

##### message

`string`

#### Returns

##### capability?

> `optional` **capability?**: [`FailureCapability`](FailureCapability.md)

##### delivery?

> `optional` **delivery?**: `"unknown"`

Hyper cannot say whether the message arrived. Do not send it as a new message; repeating with the same command id never delivers it twice.

##### host?

> `optional` **host?**: `object`

###### host.arch

> **arch**: `string`

###### host.platform

> **platform**: `string`

##### kind

> **kind**: `"signed-out"` \| `"limit-reached"` \| `"not-installed"` \| `"version-too-old"` \| `"provider-unavailable"` \| `"hyper-unavailable"` \| `"model-unavailable"` \| `"context-too-long"` \| `"sequence-capacity"` \| `"conversation-missing"` \| `"unsupported-by-provider"` \| `"invalid-request"` \| `"session-not-found"` \| `"already-running"` \| `"unauthorized"` \| `"cancelled"` \| `"other"` = `failureKindSchema`

##### limit?

> `optional` **limit?**: `string`

The harness's own name for the limit that refused the turn: the same
string as that window's `name` in `limits` events and `planLimits()`.
Absent when the harness named none.

##### message

> **message**: `string`

##### model?

> `optional` **model?**: `string`

##### provider?

> `optional` **provider?**: `string`

##### raw?

> `optional` **raw?**: `JsonValue`

##### refusal?

> `optional` **refusal?**: `"already-on-provider"` \| `"command-id-conflict"` \| `"restart-required"` \| `"stale-handoff"` \| `"fork-index-not-ready"` \| `"turn-running"`

##### resetsAt?

> `optional` **resetsAt?**: `number` \| `null`

When the harness says this limit resets. Null: the harness did not say.

##### sessionId?

> `optional` **sessionId?**: `string`

##### turnId?

> `optional` **turnId?**: `string`

##### vendorCode?

> `optional` **vendorCode?**: `string` \| `number` \| `null`

***

### vendorCode

> **vendorCode**: `object` = `VendorCode`

#### exit

> **exit**: (`__namedParameters`) => `"signal SIGABRT"` \| `"signal SIGALRM"` \| `"signal SIGBUS"` \| `"signal SIGCHLD"` \| `"signal SIGCONT"` \| `"signal SIGFPE"` \| `"signal SIGHUP"` \| `"signal SIGILL"` \| `"signal SIGINT"` \| `"signal SIGIO"` \| `"signal SIGIOT"` \| `"signal SIGKILL"` \| `"signal SIGPIPE"` \| `"signal SIGPOLL"` \| `"signal SIGPROF"` \| `"signal SIGPWR"` \| `"signal SIGQUIT"` \| `"signal SIGSEGV"` \| `"signal SIGSTKFLT"` \| `"signal SIGSTOP"` \| `"signal SIGSYS"` \| `"signal SIGTERM"` \| `"signal SIGTRAP"` \| `"signal SIGTSTP"` \| `"signal SIGTTIN"` \| `"signal SIGTTOU"` \| `"signal SIGUNUSED"` \| `"signal SIGURG"` \| `"signal SIGUSR1"` \| `"signal SIGUSR2"` \| `"signal SIGVTALRM"` \| `"signal SIGWINCH"` \| `"signal SIGXCPU"` \| `"signal SIGXFSZ"` \| `"signal SIGBREAK"` \| `"signal SIGLOST"` \| `"signal SIGINFO"` \| `` `exit ${number}` `` \| `null`

A process exit: `signal <NAME>` when killed by a valid signal (a signal
wins when both are set), else `exit <n>` for an integer status
0–4294967295 (including `exit 0`): Windows reports a crashed child's
status as an unsigned 32-bit NTSTATUS (0xC0000005 is 3221225477). A
malformed signal counts as none; anything else is null.

##### Parameters

###### \_\_namedParameters

###### signal

`Signals` \| `null`

###### status

`number` \| `null`

##### Returns

`"signal SIGABRT"` \| `"signal SIGALRM"` \| `"signal SIGBUS"` \| `"signal SIGCHLD"` \| `"signal SIGCONT"` \| `"signal SIGFPE"` \| `"signal SIGHUP"` \| `"signal SIGILL"` \| `"signal SIGINT"` \| `"signal SIGIO"` \| `"signal SIGIOT"` \| `"signal SIGKILL"` \| `"signal SIGPIPE"` \| `"signal SIGPOLL"` \| `"signal SIGPROF"` \| `"signal SIGPWR"` \| `"signal SIGQUIT"` \| `"signal SIGSEGV"` \| `"signal SIGSTKFLT"` \| `"signal SIGSTOP"` \| `"signal SIGSYS"` \| `"signal SIGTERM"` \| `"signal SIGTRAP"` \| `"signal SIGTSTP"` \| `"signal SIGTTIN"` \| `"signal SIGTTOU"` \| `"signal SIGUNUSED"` \| `"signal SIGURG"` \| `"signal SIGUSR1"` \| `"signal SIGUSR2"` \| `"signal SIGVTALRM"` \| `"signal SIGWINCH"` \| `"signal SIGXCPU"` \| `"signal SIGXFSZ"` \| `"signal SIGBREAK"` \| `"signal SIGLOST"` \| `"signal SIGINFO"` \| `` `exit ${number}` `` \| `null`

#### http

> **http**: (`status`) => `` `http ${number}` `` \| `null`

An HTTP status: an integer 100–599 becomes `http <status>`, else null.

##### Parameters

###### status

`number` \| `null` \| `undefined`

##### Returns

`` `http ${number}` `` \| `null`

#### name

> **name**: (`value`) => `string` \| `null`

A vendor's own error name: a letter, then letters, digits, `_` or `-`,
at most 40 characters; anything else is null.

##### Parameters

###### value

`string` \| `null` \| `undefined`

##### Returns

`string` \| `null`
