[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ForkPoint

# Type Alias: ForkPoint

> **ForkPoint** = \{ `kind`: `"latest"`; \} \| \{ `kind`: `"through-turn"`; `turnId`: `string`; \}

Where to fork a conversation.

## Union Members

### Type Literal

\{ `kind`: `"latest"`; \}

***

### Type Literal

\{ `kind`: `"through-turn"`; `turnId`: `string`; \}

#### kind

> `readonly` **kind**: `"through-turn"`

#### turnId

> `readonly` **turnId**: `string`

The turnId saved in turn.started, passed through without changes by the host.
