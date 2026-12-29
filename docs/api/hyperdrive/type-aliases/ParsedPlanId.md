[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / ParsedPlanId

# Type Alias: ParsedPlanId

> **ParsedPlanId** = \{ `kind`: [`PlanKind`](PlanKind.md); `scope`: `string`; \} \| \{ `id`: `string`; `kind`: `"foreign"`; \}

A plan id read back. `scope` is the role scope after the prefix, without
any vendor part, so two helpers never share a role, and a helper never
shares the root's: a session id has no `:`, so a root scope has none
and a helper scope does. An id Hyper did not mint is `foreign`.
