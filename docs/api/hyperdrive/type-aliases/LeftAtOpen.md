[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / LeftAtOpen

# Type Alias: LeftAtOpen

> **LeftAtOpen** = `object`

When a session's last turn ran, as it stood once the data folder was open.

## Properties

### lastTurn

> **lastTurn**: `object`

#### cutOffAt

> **cutOffAt**: `number` \| `null`

As `turn.completed` has it; null when the turn was not cut off.

#### endedAt

> **endedAt**: `number` = `instantSchema`

When its end was logged. After a crash that is the first opening
since, and later ones say the same.

#### startedAt

> **startedAt**: `number` = `instantSchema`

When the turn started: when the message that started it was logged.

***

### sessionId

> **sessionId**: `string` = `identifierSchema`
