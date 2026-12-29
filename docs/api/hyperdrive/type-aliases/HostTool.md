[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / HostTool

# Type Alias: HostTool

> **HostTool** = `object`

One tool an app gives the models. `name` and `description` reach the model as given.

## Properties

### description

> **description**: `string`

***

### id?

> `optional` **id?**: `string`

App-facing identifier; defaults to name.

***

### input

> **input**: `z.ZodObject`

***

### name

> **name**: `string`

***

### permission?

> `optional` **permission?**: `"allow"` \| `"harness"`

Who decides whether a call runs. `'harness'` (the default): the tool
follows the harness's own permissions, like any of its tools. `'allow'`:
the harness runs it without asking, at every permission level, through
the harness's own allow configuration. Hyper never answers an approval
itself, and a person's own rules in the harness still apply as the
harness ranks them. `docs/providers.md` says where a harness can't
honour a value.
