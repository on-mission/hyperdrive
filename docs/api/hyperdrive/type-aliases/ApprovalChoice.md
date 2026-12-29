[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ApprovalChoice

# Type Alias: ApprovalChoice

> **ApprovalChoice** = `NoNote`\<`z.infer`\<*typeof* `approvalChoiceShape`\>\>

An approve or cancel choice cannot be written with `takesNote`, also when
built by spread. Reading is lenient: a stray `takesNote` on one is dropped,
so a request never fails to parse over it.
