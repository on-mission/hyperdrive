[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive-provider](../README.md) / SettingsResult

# Type Alias: SettingsResult

> **SettingsResult** = \{ `kind`: `"applied"`; `reported`: [`SessionSettings`](SessionSettings.md); \} \| \{ `error`: [`JsonValue`](../../hyperdrive/type-aliases/JsonValue.md); `failure?`: [`Failure`](Failure.md); `kind`: `"refused"`; \}

The harness's answer to a settings change.
