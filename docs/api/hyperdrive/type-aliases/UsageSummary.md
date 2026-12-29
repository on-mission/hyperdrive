[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / UsageSummary

# Type Alias: UsageSummary

> **UsageSummary** = `object`

Sessions Hyper ran, over `[since, now]`. The vendors' own history
files are not read.

## Properties

### groups

> **groups**: readonly [`UsageSummaryGroup`](UsageSummaryGroup.md)[]

***

### incomplete

> **incomplete**: `boolean`

Some saved entries or sessions could not be read.

***

### now

> **now**: `number`

***

### sessionsUnreadable

> **sessionsUnreadable**: `number`

Sessions whose history could not be read. Their usage is excluded.

***

### since

> **since**: `number`

***

### totals

> **totals**: `UsageSummaryTotals`

***

### unreadableSessions

> **unreadableSessions**: readonly `UnreadableSession`[]

The session ids and reasons for the omitted histories.
