[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / HostToolCallOf

# Type Alias: HostToolCallOf\<Tools\>

> **HostToolCallOf**\<`Tools`\> = \{ \[Index in keyof Tools\]: Omit\<HostToolCall, "tool" \| "input"\> & \{ input: z.output\<Tools\[Index\]\["input"\]\>; tool: Tools\[Index\] extends \{ id: infer Id extends string \} ? Id : "id" extends keyof Tools\[Index\] ? string : Tools\[Index\]\["name"\] \} \}\[`number`\]

The call a handler gets: a union over the tools, so `tool` narrows `input`.

## Type Parameters

### Tools

`Tools` *extends* readonly [`HostTool`](HostTool.md)[]
