[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / CommandEntry

# Type Alias: CommandEntry

> **CommandEntry** = `object`

One command or skill the harness lists.

## Properties

### argumentHint?

> `optional` **argumentHint?**: `string`

What to type after it, when the harness says.

***

### description?

> `optional` **description?**: `string`

***

### disabled?

> `optional` **disabled?**: `true`

Listed, but the harness will not run it.

***

### invoke?

> `optional` **invoke?**: `string`

The text that runs it in an ordinary message: `/review`, `$review`.
Absent: the harness gives no way to run this entry from message text.

***

### name

> **name**: `string`

As the harness lists it, with no leading slash.

***

### path?

> `optional` **path?**: `string`

The file that defines it, when the harness gives one.

***

### plugin?

> `optional` **plugin?**: `string`

The plugin's name or id, when the harness names it.

***

### source?

> `optional` **source?**: `"user"` \| `"built-in"` \| `"project"` \| `"plugin"` \| `"admin"`

Where it comes from, when the harness says so in a word the provider knows.
