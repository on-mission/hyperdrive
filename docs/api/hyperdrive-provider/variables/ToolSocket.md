[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / ToolSocket

# Variable: ToolSocket

> `const` **ToolSocket**: `object`

Carry a provider's declared consumer tools over an MCP stdio server.

## Type Declaration

### apply()

> **apply**(`state`, `tools`, `origin`, `entry`, `context`): readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

Fold the MCP traffic and its write receipts. Pass the caller and turn known to the provider.

#### Parameters

##### state

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

##### tools

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

##### origin

[`RequestOrigin`](../interfaces/RequestOrigin.md)

##### entry

[`RecordEntry`](../type-aliases/RecordEntry.md)

##### context

[`FoldContext`](../interfaces/FoldContext.md)

#### Returns

readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

### beginChange()

> **beginChange**(`state`, `previous`, `tools`, `id`, `context`): `object`

Install a recorded list and wait for each notification's write receipt.

#### Parameters

##### state

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

##### previous

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

##### tools

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

##### id

`string`

##### context

[`FoldContext`](../interfaces/FoldContext.md)

#### Returns

`object`

##### change

> **change**: \{ `id`: `string`; `previous`: [`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md); `tools`: [`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md); `waiting`: \{\[`k`: `string`\]: [`ConnectionId`](../type-aliases/ConnectionId.md); \}; \} \| `null`

##### out

> **out**: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

### encode()

> **encode**(`state`, `command`): readonly [`Encoded`](../interfaces/Encoded.md)[] \| `undefined`

Route a tool result to the exact connection and typed request ID that asked for it.

#### Parameters

##### state

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

##### command

[`Command`](../type-aliases/Command.md)

#### Returns

readonly [`Encoded`](../interfaces/Encoded.md)[] \| `undefined`

### endTurn()

> **endTurn**(`state`, `turnId`): readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

Close outstanding calls owned by an ended turn before saving its body.

#### Parameters

##### state

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

##### turnId

`string`

#### Returns

readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

### initial()

> **initial**(`options?`): [`ToolSocketState`](../type-aliases/ToolSocketState.md)

Start empty for a new agent. On continue use the state saved in the turn body.

#### Parameters

##### options?

###### listChanged?

`boolean`

#### Returns

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

### install()

> **install**(`state`, `tools`, `changeId`): readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

Apply a recorded complete set before returning notification actions.
The caller must invoke this only while folding the ordered change record.
A repeat with the same change id produces identical action IDs.

#### Parameters

##### state

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

##### tools

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

##### changeId

`string`

#### Returns

readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]

### launch()

> **launch**(`launch`, `input`, `options?`): [`LaunchSpec`](../type-aliases/LaunchSpec.md)

Ask the keeper to own the listener for this agent process.

#### Parameters

##### launch

[`LaunchSpec`](../type-aliases/LaunchSpec.md)

##### input

`SocketInput`

##### options?

###### includeEmpty?

`boolean`

#### Returns

[`LaunchSpec`](../type-aliases/LaunchSpec.md)

### ownsTool()

> **ownsTool**(`tools`, `nativeName`, `qualifyName?`): `boolean`

Suppress a harness display event for a call already shown by this socket.

#### Parameters

##### tools

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

##### nativeName

`string`

##### qualifyName?

(`server`, `tool`) => `string`

#### Returns

`boolean`

### server()

> **server**(`input`, `name?`, `route?`, `options?`): `object`[]

Include this entry alongside the consumer's MCP servers in startup and resume.
A provider whose vendor allows only its own command passes `route`: the
command and arguments the vendor starts, and the variable that carries the
socket path.

#### Parameters

##### input

`SocketInput`

##### name?

`string` = `...`

##### route?

`SocketRelay`

##### options?

###### includeEmpty?

`boolean`

#### Returns

`object`[]

### settleChange()

> **settleChange**(`state`, `change`, `entry`, `provider`): \{ `change`: `null`; `out`: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]; `tools?`: `undefined`; \} \| \{ `change`: `null`; `out`: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]; `tools`: [`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md); \} \| \{ `change`: `ToolSocketChange`; `out`: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]; `tools?`: `undefined`; \}

Complete or roll back a change when its notifications receive outcomes.

#### Parameters

##### state

[`ToolSocketState`](../type-aliases/ToolSocketState.md)

##### change

`ToolSocketChange` \| `null`

##### entry

[`RecordEntry`](../type-aliases/RecordEntry.md)

##### provider

`string`

#### Returns

\{ `change`: `null`; `out`: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]; `tools?`: `undefined`; \} \| \{ `change`: `null`; `out`: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]; `tools`: [`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md); \} \| \{ `change`: `ToolSocketChange`; `out`: readonly [`FoldOutput`](../type-aliases/FoldOutput.md)\<`never`\>[]; `tools?`: `undefined`; \}

### withHostTools()

> **withHostTools**(`body`, `tools`): [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

#### Parameters

##### body

[`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)

##### tools

[`DeclaredToolSet`](../type-aliases/DeclaredToolSet.md)

#### Returns

[`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md)
