[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / AskedQuestion

# Type Alias: AskedQuestion

> **AskedQuestion** = `object`

One question of an ask.

## Properties

### allowsText

> **allowsText**: `boolean`

A typed answer is accepted.

***

### header?

> `optional` **header?**: `string`

A short label, when the harness gives one.

***

### id

> **id**: `string`

***

### multiSelect

> **multiSelect**: `boolean`

More than one option may be picked.

***

### options

> **options**: `object`[]

Empty: the question is answered with text only.

#### description?

> `optional` **description?**: `string`

#### label

> **label**: `string`

#### preview?

> `optional` **preview?**: `string`

Text the harness shows for this choice before it is picked (Claude's preview).

***

### secret?

> `optional` **secret?**: `true`

The harness asks for the answer to be hidden.

***

### text

> **text**: `string`
