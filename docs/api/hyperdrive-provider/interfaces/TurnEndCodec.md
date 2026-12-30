[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / TurnEndCodec

# Interface: TurnEndCodec\<Body\>

Hyper owns the envelope (manager.ts TurnEndRecord). The provider owns
the body: threads, settings it tracks, helper threads and background
tasks that outlive the turn, EVERY request still open (so it can be
shown again after deletion), the resume handle, decoder remainder.

## Type Parameters

### Body

`Body` *extends* [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

## Properties

### bodyVersion

> `readonly` **bodyVersion**: `number`

Raise this when an older saved body would be misread by the new fold.

## Methods

### migrate()

> **migrate**(`input`): `Body` \| \{ `refused`: [`Failure`](../type-aliases/Failure.md); \}

#### Parameters

##### input

###### body

[`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

###### fromVersion

`number`

#### Returns

`Body` \| \{ `refused`: [`Failure`](../type-aliases/Failure.md); \}

***

### withHostTools()?

> `optional` **withHostTools**(`body`, `tools`): [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

Update the legacy-readable tool selection in a saved turn body.

#### Parameters

##### body

[`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

##### tools

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

#### Returns

[`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)
