[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ResolvedSelection

# Type Alias: ResolvedSelection

> **ResolvedSelection** = `z.infer`\<*typeof* `resolvedSelectionSchema`\> & `object`

A selection `Catalogue.resolve` has checked, or one
`Catalogue.storedSelection` trusted from a session record. `settings`
holds only values that are sent.
An `omit` option the caller left out is not a key: never null, and
never undefined that a serializer would write as null. That is the
value stored on the session record, written on `session.started`,
sent on the endpoint wire, and handed to a provider. A provider
encodes "send nothing" by leaving the vendor field out. On Codex a
JSON null service tier means the user chose no tier and overrides
their own config; a missing key lets that config apply.

## Type Declaration

### \[resolvedSelectionBrand\]

> `readonly` **\[resolvedSelectionBrand\]**: `true`
