[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Fold

# Interface: Fold\<State, Body, Start\>

Reads the record and says what happened.

## Type Parameters

### State

`State`

### Body

`Body` *extends* [`JsonValue`](../type-aliases/JsonValue.md)

### Start

`Start` *extends* [`StartInput`](../type-aliases/StartInput.md)\<`Body`\> = [`StartInput`](../type-aliases/StartInput.md)\<`Body`\>

## Methods

### apply()

> **apply**(`state`, `entry`, `ctx`): `object`

Fold one record entry in. Pure.
The manager calls this identically while catching up and while live:
the fold cannot tell the difference and must not need to. What the
manager DOES with the outputs differs (manager.ts, the pump): while
catching up, nothing is sent, armed, run or shown; only state is built.
The first entry after a settled end receives startByte set to
replayFrom.byteOffset, with the original entry bytes, so a chunk that ended one turn and began the
next is never applied twice (r3, arch r2).

#### Parameters

##### state

`State`

##### entry

[`RecordEntry`](../type-aliases/RecordEntry.md)

##### ctx

[`FoldContext`](FoldContext.md)

#### Returns

`object`

##### out

> **out**: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`Body`\>[]

##### state

> **state**: `State`

***

### initial()

> **initial**(`input`): `object`

The state at the start of a record.
  mode 'new':    a brand-new conversation. `out` declares the opening
                 sends (e.g. Codex `initialize`).
  mode 'resume': a new agent process for an existing conversation.
                 `out` declares the resume sends (Codex `initialize`,
                 then `thread/resume` once the reply arrives). The
                 resume sends re-declare everything the vendor was told
                 at start that it doesn't persist itself, e.g. Grok's
                 MCP server entry for our tool socket goes on
                 session/resume and session/load too, not only
                 session/new (r4, Grok reviewer r3).
  mode 'continue': rebuilding from a settled turn end within the SAME
                 process. No sends: the process is already running.
Startup is a state machine driven by replies in the record, so a host
that attaches halfway through a handshake simply continues it (D22).

#### Parameters

##### input

`Start`

#### Returns

`object`

##### out

> **out**: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`Body`\>[]

##### state

> **state**: `State`
