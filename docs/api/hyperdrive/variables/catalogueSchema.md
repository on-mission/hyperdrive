[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / catalogueSchema

# Variable: catalogueSchema

> `const` **catalogueSchema**: `ZodObject`\<\{ `defaultModelId`: `ZodOptional`\<`ZodString`\>; `fetchedAt`: `ZodNumber`; `models`: `ZodArray`\<`ZodObject`\<\{ `contextWindow`: `ZodNullable`\<`ZodObject`\<\{ `source`: `ZodEnum`\<\{ `estimate`: `"estimate"`; `hyper`: `"hyper"`; `vendor`: `"vendor"`; \}\>; `tokens`: `ZodNumber`; \}, `$strip`\>\>; `description`: `ZodOptional`\<`ZodPipe`\<`ZodString`, `ZodTransform`\<`string` \| `undefined`, `string`\>\>\>; `displayName`: `ZodString`; `family`: `ZodNullable`\<`ZodString`\>; `hidden`: `ZodOptional`\<`ZodLiteral`\<`true`\>\>; `id`: `ZodString`; `maker`: `ZodString`; `options`: `ZodArray`\<`ZodDiscriminatedUnion`\<\[`ZodObject`\<\{ `apply`: `ZodObject`\<..., ...\>; `choices`: `ZodArray`\<...\>; `default`: `ZodOptional`\<...\>; `description`: `ZodOptional`\<...\>; `id`: `ZodString`; `kind`: `ZodLiteral`\<...\>; `label`: `ZodString`; `role`: `ZodOptional`\<...\>; \}, `$strip`\>, `ZodObject`\<\{ `apply`: `ZodObject`\<..., ...\>; `default`: `ZodBoolean`; `description`: `ZodOptional`\<...\>; `id`: `ZodString`; `kind`: `ZodLiteral`\<...\>; `label`: `ZodString`; `role`: `ZodOptional`\<...\>; `unavailable`: `ZodOptional`\<...\>; \}, `$strip`\>\], `"kind"`\>\>; `recommended`: `ZodBoolean`; `retiresAt`: `ZodOptional`\<`ZodNumber`\>; `successor`: `ZodOptional`\<`ZodObject`\<\{ `id`: `ZodString`; `note`: `ZodOptional`\<`ZodString`\>; \}, `$strip`\>\>; `vendorDefault`: `ZodOptional`\<`ZodLiteral`\<`true`\>\>; `version`: `ZodNullable`\<`ZodString`\>; \}, `$strip`\>\>; `plan`: `ZodNullable`\<`ZodString`\>; `provider`: `ZodString`; \}, `$strip`\>
