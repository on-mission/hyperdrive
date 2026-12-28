# Standard provider live suite

From `packages/hyper`, build the package and run the suite under the normal signed-in accounts:

```sh
pnpm run build
HYPER_STANDARD_LIVE=codex,claude pnpm exec vitest run src/standard
```

Build the Rust keeper first. Use `HYPER_KEEPER_BINARY` to point to another build. Vitest's `-t` can run one case, such as `-t 'codex inputs'`.

Add one entry to `providers.ts` with the public provider factory, a small model ID or catalogue pattern, and any fixture setup. Set `standIn: true` on an entry when its factory runs a stand-in so the result lines identify that run. The cases call the public manager and use the provider's `support` to choose capability assertions. All profiles and workspaces are temporary. Claude uses the existing sign-in and the installed SDK, with personal settings excluded so permission hooks leave approvals for the test to answer. Cursor runs with `local.settingSources: []` for the same reason: no personal or project rules, skills, hooks or MCP servers.

`steer` sends after an observed shell-tool start. It requires one user message and the new reply in that same turn, with no interruption or second turn. `vendor-steer` applies the same check after an autonomous start. The case reports **not exercised** when its background trigger yields no autonomous turn, or there is no trigger for that provider.
