[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SummarizeRangeInput

# Type Alias: SummarizeRangeInput

> **SummarizeRangeInput** = `object`

What `summarizeRange()` takes.

## Properties

### above?

> `optional` **above?**: `object`

#### messageId

> **messageId**: `string`

***

### below?

> `optional` **below?**: `object`

#### messageId

> **messageId**: `string`

***

### fallback?

> `optional` **fallback?**: `false`

Do not start a fresh summarizer if the source cannot be forked.

***

### prompt?

> `optional` **prompt?**: `string`

Asked in place of Hyper's own request for a summary.

***

### sessionId

> **sessionId**: `string`

***

### signal?

> `optional` **signal?**: `AbortSignal`

***

### words?

> `optional` **words?**: `number`

Ask for at most this many words: 300 by default. A `prompt` is asked as given.
