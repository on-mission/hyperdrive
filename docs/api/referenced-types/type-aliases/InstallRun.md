[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [referenced-types](../README.md) / InstallRun

# Type Alias: InstallRun

> **InstallRun** = `object`

## Properties

### cancel

> **cancel**: () => `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

***

### command

> **command**: `object`

#### method

> **method**: `InstallMethod`

#### platform

> **platform**: `InstallPlatform`

***

### events

> **events**: () => `AsyncIterable`\<[`InstallEvent`](../../hyperdrive/type-aliases/InstallEvent.md)\>

#### Returns

`AsyncIterable`\<[`InstallEvent`](../../hyperdrive/type-aliases/InstallEvent.md)\>

***

### result

> **result**: `Promise`\<[`InstallResult`](../../hyperdrive/type-aliases/InstallResult.md)\>

***

### runId

> **runId**: `string`
