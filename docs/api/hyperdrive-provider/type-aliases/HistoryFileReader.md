[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / HistoryFileReader

# Type Alias: HistoryFileReader

> **HistoryFileReader** = `object`

A source with its state type closed over, so sources with different
states sit in one list. The cache keeps each state as JSON; it is
parsed with the source's `stateSchema` before a scanner sees it.

## Properties

### folders

> **folders**: readonly `string`[]

***

### fresh

> **fresh**: () => `HistoryScanner`\<`JsonValue`\>

A scanner for a file read from its start.

#### Returns

`HistoryScanner`\<`JsonValue`\>

***

### markers

> **markers**: readonly `string`[]

***

### prices?

> `optional` **prices?**: `PriceTable`

Absent: no request from this source is priced.

***

### readRecords?

> `optional` **readRecords?**: (`input`) => `Promise`\<\{ `records`: [`HistoryRecord`](HistoryRecord.md)[]; `sources`: `RecordReaderSourceReport`[]; \}\>

Provider-owned metadata reader, used for non-JSONL history.

#### Parameters

##### input

###### cache?

`HistoryRecordCache`

###### signal

`AbortSignal`

###### since?

`number`

#### Returns

`Promise`\<\{ `records`: [`HistoryRecord`](HistoryRecord.md)[]; `sources`: `RecordReaderSourceReport`[]; \}\>

***

### resume

> **resume**: (`saved`) => `HistoryScanner`\<`JsonValue`\> \| `null`

A scanner carrying on from a kept state, or null when the state fails
the source's schema and the file must be read from its start.

#### Parameters

##### saved

`JsonValue`

#### Returns

`HistoryScanner`\<`JsonValue`\> \| `null`

***

### sessionSpeed

> **sessionSpeed**: (`settings`) => `HistorySpeed` \| `null`

#### Parameters

##### settings

`Settings`

#### Returns

`HistorySpeed` \| `null`
