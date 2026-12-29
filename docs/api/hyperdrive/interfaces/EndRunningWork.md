[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / EndRunningWork

# Interface: EndRunningWork

One request to the agent to end what it is running, and how to read its
answer. Hyper writes `bytes` on `connection`, then gives `ended` every
later record entry in order, and stops the agent once `ended` returns
true, the agent has exited, or the consumer's signal aborts. Hyper sets
no time limit of its own. The stop follows however the wait ends.

## Extends

- [`Encoded`](../../referenced-types/interfaces/Encoded.md)

## Properties

### bytes

> `readonly` **bytes**: `Uint8Array`

#### Inherited from

[`Encoded`](../../referenced-types/interfaces/Encoded.md).[`bytes`](../../referenced-types/interfaces/Encoded.md#bytes)

***

### connection

> `readonly` **connection**: [`ConnectionId`](../type-aliases/ConnectionId.md)

#### Inherited from

[`Encoded`](../../referenced-types/interfaces/Encoded.md).[`connection`](../../referenced-types/interfaces/Encoded.md#connection)

## Methods

### ended()

> **ended**(`entry`): `boolean`

Whether this entry shows the work has ended, or that this agent cannot
end it (one launched before the provider had this step). May keep state
between calls: a chunk can end partway through a message.

#### Parameters

##### entry

[`RecordEntry`](../type-aliases/RecordEntry.md)

#### Returns

`boolean`
