[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Driver

# Interface: Driver\<State, Action\>

Turns commands into the harness's bytes.

## Type Parameters

### State

`State`

### Action

`Action` *extends* [`EncodedAction`](../type-aliases/EncodedAction.md) = [`Encoded`](../../referenced-types/interfaces/Encoded.md)

## Properties

### handoffAsItem?

> `readonly` `optional` **handoffAsItem?**: `true`

True: a pending handoff arrives beside a single prompt as its `context`,
and the driver sends it as an item of its own in front of the message.
Absent: Hyper puts the handoff in front of the prompt's text, with a
blank line between, so a driver that never reads `context` still
delivers it.

## Methods

### encode()

> **encode**(`state`, `command`, `commandId`): readonly `Action`[] \| \{ `refused`: [`Failure`](../type-aliases/Failure.md); \} \| \{ `wait`: `"agent-ready"`; \}

Bytes for one command. `commandId` is minted by the manager (for
answers and tool results it IS the RequestId). The manager saves the
command AND the returned Encoded[] together before the first write, so
after a crash it finishes the same bytes rather than re-encoding from
different state (r4, Opus R3, Codex reviewer r3). Write i goes out as
opId.command(incarnation, commandId, i); any vendor request id is
derived from commandId and i. Replies echo the vendor's request id with
its exact type.
For a written steer, the fold reports accepted or missed while the agent
stays alive, even if the reply arrives after the owning turn ends.
A first prompt may wait for startup to finish. The pump retries its
encoding after folding more records and fails the wait if the agent ends.

#### Parameters

##### state

`State`

##### command

[`Command`](../type-aliases/Command.md)

##### commandId

`string`

#### Returns

readonly `Action`[] \| \{ `refused`: [`Failure`](../type-aliases/Failure.md); \} \| \{ `wait`: `"agent-ready"`; \}
