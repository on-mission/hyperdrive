[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / UsageHistory

# Type Alias: UsageHistory

> **UsageHistory** = `object`

The user's usage, as the vendors' own history files hold it.

## Properties

### cache

> **cache**: `object`

How Hyper's cache in use was loaded from its file.

#### droppedEntries

> **droppedEntries**: `number` = `count`

Entries in the file left out for not being an entry's shape.

#### load

> **load**: `"unreadable"` \| `"missing"` \| `"corrupt"` \| `"old-version"` \| `"loaded"` = `cacheLoadSchema`

***

### cacheWriteFailures

> **cacheWriteFailures**: `number` = `count`

Writes of the cache file that failed since the last one that worked.

***

### durationMs

> **durationMs**: `number` = `count`

***

### hourly

> **hourly**: `object`

The last 24 hours by clock hour in `timeZone`: the same rows, keyed by
the hour's start. Nothing older is kept by the hour.

#### hours

> **hours**: `number`[]

Every hour covered, by its first instant, oldest first: the hour
that held this instant 24 hours ago through the current one, so 25.
Only requests of the last 24 hours count, so the first and last
hours are partial. Each is an hour of real time, except on a day a
zone's clocks move by half an hour; a clock label that repeats when
clocks go back is two hours. An hour with no requests has no rows.

#### rows

> **rows**: `object`[]

***

### incomplete?

> `optional` **incomplete?**: `boolean`

Some available history could not be read or attributed.

***

### rows

> **rows**: `object`[]

#### cache

> **cache**: `object`

What caching cost and saved on this row's priced requests, in USD,
each request priced at its own rates. Caching is only on input; the
cached token counts are `tokens.cachedRead` and `tokens.cacheCreation`.

##### cache.readFullPriceUsd

> **readFullPriceUsd**: `number`

What the same read tokens would have cost as normal input.

##### cache.readPaidUsd

> **readPaidUsd**: `number`

What the cache reads cost.

##### cache.savingsUsd

> **savingsUsd**: `number`

readFullPrice − readPaid − (writePaid − writeFullPrice): what caching
saved, net of what writing to the cache cost beyond normal input.

##### cache.unknownRequests

> **unknownRequests**: `number` = `count`

Requests none of this can be worked out for; never guessed.

##### cache.writeFullPriceUsd

> **writeFullPriceUsd**: `number`

What the written tokens would have cost as normal input.

##### cache.writePaidUsd

> **writePaidUsd**: `number`

What writing to the cache cost, each tier at its own rate.

#### costUsd

> **costUsd**: `number` \| `null`

The estimated cost of the priced requests, from Hyper's price table.
Null when none of them is priced.

#### day

> **day**: `string` = `daySchema`

`YYYY-MM-DD` in the caller's time zone.

#### inHyper

> **inHyper**: `boolean`

True when the request belongs to a session Hyper ran.

#### model

> **model**: `string`

#### name

> **name**: `object` = `namedModelSchema`

`model`'s name, from the provider's own mapping.

##### name.family

> **family**: `string` \| `null`

##### name.id

> **id**: `string`

##### name.maker

> **maker**: `string`

##### name.version

> **version**: `string` \| `null`

#### provider

> **provider**: `string` = `identifierSchema`

#### requests

> **requests**: `number` = `count`

#### tokens

> **tokens**: `object`

##### tokens.cacheCreation

> **cacheCreation**: `number` = `count`

##### tokens.cachedRead

> **cachedRead**: `number` = `count`

##### tokens.input

> **input**: `number` = `count`

Includes cached reads and cache writes.

##### tokens.output

> **output**: `number` = `count`

Includes reasoning.

##### tokens.reasoning

> **reasoning**: `number` \| `null`

Null when the vendor does not report it for every request in the
row: a partial sum would read as the whole.

#### unpricedRequests

> **unpricedRequests**: `number` = `count`

Requests whose model or counts Hyper has no price for.

***

### since

> **since**: `number` \| `null`

Requests before this instant are left out. Null reads everything.

***

### sources

> **sources**: `object`[]

#### duplicates

> **duplicates**: `number` = `count`

Copies of a request already counted.

#### durationMs

> **durationMs**: `number` = `count`

#### earliestAt

> **earliestAt**: `number` \| `null`

The earliest request in the files read, before `since` is applied;
null when there is none. The vendor keeps only what is still on
disk, so its history starts here even when `since` is earlier.

#### failedFiles

> **failedFiles**: `number` = `count`

Files whose read failed with any other error.

#### files

> **files**: `number` = `count`

#### filesFromCache

> **filesFromCache**: `number` = `count`

Files unchanged since the last read, taken from Hyper's cache.

#### filesSkipped

> **filesSkipped**: `number` = `count`

Files skipped because they were last written before `since`.

#### folders

> **folders**: `string`[]

#### found

> **found**: `boolean`

False when none of the folders exists.

#### malformed

> **malformed**: `number` = `count`

#### pending

> **pending**: `number` = `count`

Requests read but still held, unbilled, at the end of their file,
waiting for a line that says how to count them.

#### pricing

> **pricing**: \{ `asOf`: `string`; `source`: `string`; \} \| `null`

Where this provider's costs come from: who keeps its price table and
the day its rows were read. Null when it has none, so nothing it read
is priced. A model without a price is never guessed.

#### provider

> **provider**: `string` = `identifierSchema`

#### records

> **records**: `number` = `count`

#### unlistedFolders

> **unlistedFolders**: `number` = `count`

Folders that exist but could not be listed. Their files are left out
of this read, and Hyper's cache of them is kept.

#### unreadableFiles

> **unreadableFiles**: `number` = `count`

Files the system would not let Hyper read: an error with a code.

***

### timeZone

> **timeZone**: `string`
