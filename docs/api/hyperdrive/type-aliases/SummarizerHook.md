[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / SummarizerHook

# Type Alias: SummarizerHook

> **SummarizerHook** = `Exclude`\<`NonNullable`\<`SummarizeData`\[`"summarizer"`\]\>, \{ `hook`: `true`; \}\> \| ((`slice`) => `Promise`\<`string`\>)

Who writes the summary: a provider and model to ask, or a function. A
function is logged only as `{ hook: true }`.
