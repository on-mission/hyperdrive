[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / FoldContext

# Interface: FoldContext

The only "outside" facts a fold may use. All derived from the record.

## Properties

### incarnation

> `readonly` **incarnation**: [`Incarnation`](../type-aliases/Incarnation.md)

***

### startByte

> `readonly` **startByte**: `number`

The first entry after a settled end may begin partway in:
`startByte` is where this fold should start reading `entry.bytes`.
Offsets passed to anchorAt stay absolute within the entry (r4, arch r3).

## Methods

### anchorAt()

> **anchorAt**(`absoluteByteOffset`): [`MessageAnchor`](MessageAnchor.md)

#### Parameters

##### absoluteByteOffset

`number`

#### Returns

[`MessageAnchor`](MessageAnchor.md)
