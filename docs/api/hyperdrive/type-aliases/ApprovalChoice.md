[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ApprovalChoice

# Type Alias: ApprovalChoice

> **ApprovalChoice** = `NoContent`\<`NoNote`\<`z.infer`\<*typeof* `approvalChoiceShape`\>\>\>

Only a decline can be written with `takesNote`, and only an approve with
`contentSchema`, also when built by spread. Reading is lenient: a stray one
is dropped, so a request never fails to parse over it.
