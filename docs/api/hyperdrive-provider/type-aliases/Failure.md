[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / Failure

# Type Alias: Failure

> **Failure** = `{ readonly [Field in Exclude<keyof FailureData, "message">]?: Exclude<FailureData[Field], undefined> }` & `object`

Failure data passed across the provider contract.

## Type Declaration

### code

> `readonly` **code**: `string`

### detail?

> `readonly` `optional` **detail?**: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

### message

> `readonly` **message**: `string`
