[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ApprovalSubject

# Type Alias: ApprovalSubject

> **ApprovalSubject** = \{ `command`: `string`; `cwd?`: `string`; `kind`: `"command"`; \} \| \{ `kind`: `"file-change"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `kind`: `"file-read"`; `paths`: \[`string`, `...string[]`\]; \} \| \{ `command?`: `string`; `host`: `string`; `kind`: `"network"`; `url?`: `string`; \} \| \{ `description`: `string`; `kind`: `"access"`; `paths?`: `string`[]; \} \| \{ `kind`: `"mcp-tool"`; `server?`: `string`; `tool`: `string`; \} \| \{ `folder`: `string`; `gates`: `string`[]; `kind`: `"folder-trust"`; \} \| \{ `kind`: `"other"`; `title`: `string`; \}

What an approval is about, in a readable form.
