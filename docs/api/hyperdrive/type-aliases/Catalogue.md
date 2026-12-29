[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / Catalogue

# Type Alias: Catalogue

> **Catalogue** = `object`

The models a provider lists, with their options.

## Properties

### defaultModelId?

> `optional` **defaultModelId?**: `string`

***

### fetchedAt

> **fetchedAt**: `number` = `instantSchema`

***

### models

> **models**: `object`[]

#### contextWindow

> **contextWindow**: \{ `source`: `"hyper"` \| `"vendor"` \| `"estimate"`; `tokens`: `number`; \} \| `null` = `contextWindowSchema`

The model's window by default. With a variant option, the default
choice's; each variant carries its own.

#### description?

> `optional` **description?**: `string` = `oneLineDescriptionSchema`

One line about the model: the vendor's own, or, where the vendor
sends none, a sentence the provider writes from the vendor's
published model docs. Absent when there is neither.

#### displayName

> **displayName**: `string`

#### family

> **family**: `string` \| `null`

The family word (`Opus`, `Sol`, `Carbon`, `Build`) and version
(`5.5`, `6.1`, `4`). Family is null when the vendor's id has none;
both are null when the provider can't read the id.

#### hidden?

> `optional` **hidden?**: `true`

#### id

> **id**: `string`

#### maker

> **maker**: `string`

Who makes it, as people name them: `Claude`, `GPT`, `Gemini`, `Grok`.

#### options

> **options**: (\{ `apply`: \{ `scope`: `"session"` \| `"server"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `choices`: `object`[]; `default?`: `string`; `description?`: `string`; `id`: `string`; `kind`: `"select"`; `label`: `string`; `role?`: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`; \} \| \{ `apply`: \{ `scope`: `"session"` \| `"server"`; `unset`: `"omit"` \| `"send-default"`; `when`: `"start"` \| `"anytime"`; \}; `default`: `boolean`; `description?`: `string`; `id`: `string`; `kind`: `"boolean"`; `label`: `string`; `role?`: `"effort"` \| `"speed"` \| `"context"` \| `"permission"` \| `"interaction"`; `unavailable?`: \{ `reason`: `string`; \}; \})[]

#### recommended

> **recommended**: `boolean`

#### retiresAt?

> `optional` **retiresAt?**: `number`

#### successor?

> `optional` **successor?**: `object`

##### successor.id

> **id**: `string`

##### successor.note?

> `optional` **note?**: `string`

#### vendorDefault?

> `optional` **vendorDefault?**: `true`

#### version

> **version**: `string` \| `null`

***

### plan

> **plan**: `string` \| `null`

***

### provider

> **provider**: `string`
