[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ProviderOptions

# Type Alias: ProviderOptions

> **ProviderOptions** = `object`

Options for a built-in provider.

## Properties

### clientName

> **clientName**: `string`

The app using Hyper, named to the vendor.

***

### dataDirectory?

> `optional` **dataDirectory?**: `string`

Where the provider keeps its own files. Claude and Cursor install their
vendor's SDK here. Use the session manager's data folder.

***

### executable?

> `optional` **executable?**: `string`

The harness's executable, instead of the one Hyper finds.

***

### home?

> `optional` **home?**: `string`

The harness's home folder, where the harness allows another one.
