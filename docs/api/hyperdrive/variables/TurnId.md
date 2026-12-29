[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / TurnId

# Variable: TurnId

> **TurnId**: `object`

A turn's display id, `T1`, `T2`, ... in the order its session started
them, and the refs to its parts: the one place that mints and checks
them. Ids are derived from append order (`TurnIndex.build`); none is
stored.

## Type Declaration

### agent

> **agent**: (`id`) => `string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``

#### Parameters

##### id

`string` & `$brand`\<`"TurnId"`\>

#### Returns

`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``

### nth

> **nth**: (`n`) => `string` & `$brand`\<`"TurnId"`\>

The id of a session's `n`th turn, counting from 1.

#### Parameters

##### n

`number`

#### Returns

`string` & `$brand`\<`"TurnId"`\>

### refSchema

> **refSchema**: `ZodUnion`\<readonly \[`$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\>, `ZodTemplateLiteral`\<`` `${string & $brand<"TurnId">}.you` ``\>, `ZodTemplateLiteral`\<`` `${string & $brand<"TurnId">}.agent` ``\>, `ZodTemplateLiteral`\<`` `${string & $brand<"TurnId">}.tool.${string}` ``\>\]\> = `turnRefSchema`

### schema

> **schema**: `$ZodBranded`\<`ZodString`, `"TurnId"`, `"out"`\> = `turnIdSchema`

### tool

> **tool**: (`id`, `n`) => `string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``

The turn's `n`th tool, counting from 1.

#### Parameters

##### id

`string` & `$brand`\<`"TurnId"`\>

##### n

`number`

#### Returns

`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``

### you

> **you**: (`id`) => `string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``

#### Parameters

##### id

`string` & `$brand`\<`"TurnId"`\>

#### Returns

`string` & `$brand`\<`"TurnId"`\> \| `` `${string & $brand<"TurnId">}.you` `` \| `` `${string & $brand<"TurnId">}.agent` `` \| `` `${string & $brand<"TurnId">}.tool.${string}` ``
