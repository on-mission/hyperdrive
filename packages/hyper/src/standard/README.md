# Standard provider tests

The offline standard tests use fixtures and stand-ins. From the repository
root, `pnpm run verify` runs them with the newly built Keeper. To run just
these tests after building Hyper and Keeper:

```sh
pnpm --filter ./packages/hyper exec vitest run --maxWorkers=2 src/standard
```

Use `HYPER_KEEPER_TEST_BINARY` to point offline Vitest at an existing
Keeper. The [offline cross-release guide](cross-build/README.md) shows
how to test two built checkouts without provider accounts.

To opt into real provider tests, use signed-in test accounts and name the
providers to run. From `packages/hyper`:

```sh
pnpm run build
HYPER_STANDARD_LIVE=codex,claude pnpm exec vitest run --maxWorkers=2 src/standard/standard-live.test.ts
```

In PowerShell, set `$env:HYPER_STANDARD_LIVE = 'codex,claude'` before running
Vitest and remove it with `Remove-Item Env:HYPER_STANDARD_LIVE` afterward.
Set `HYPER_KEEPER_BINARY` to override the Keeper for these signed-in cases,
using the `.exe` path on Windows. Use `-t` to select a single case, and
`HYPER_STANDARD_RESULTS` to set the JSONL results path.

`HYPER_STANDARD_ACCOUNT_LIMITS` is a comma-separated list of
`<provider>:<feature>` for a feature an account's admin has blocked. Set
`antigravity:mcp` for a Gemini Enterprise account whose allow-list blocks
MCP servers. `tool-image` and `tool-ui` then report not on this account,
and so does `live-tools`, because that provider's host tools are an MCP
server. `inputs` skips its MCP check and still checks host tools, then
reports not on this account when those checks pass. The same allow-list
blocks the host-tool relay, so also set `antigravity:host-tools`: the
runner then skips `inputs` and `live-tools` before they start.

Use a persistent results path for runs on machines that may reboot. On a
failure, the results row links to a unique directory under
`<results filename>-evidence` beside the JSONL. It contains the case console
and Keeper record segments and checkpoints. Conversation stages appear in
the console with elapsed timings.

Cases ask the model to use no tools on prompts that only need a reply. The
fixture declines unexpected blocking requests using the public manager and
puts the declined subjects in `declinedRequests` in the JSONL. Approval and
question cases still answer the requests they are exercising.

Add one entry to `providers.ts` with the public provider factory, a small model ID or catalogue pattern, and any fixture setup. Set `standIn: true` on an entry when its factory runs a stand-in so the result lines identify that run. The cases call the public manager and use the provider's `support` to choose capability assertions. All profiles and workspaces are temporary. Claude uses the existing sign-in and the installed SDK, with personal settings excluded so permission hooks leave approvals for the test to answer. Cursor runs with `local.settingSources: []` for the same reason: no personal or project rules, skills, hooks or MCP servers.

`skill-from-text` writes a skill whose reply is a random marker, names it as `$name` in the middle of a message, and requires the marker in the reply with no tool used. Providers whose listed commands have no `$` form report not supported.

`steer` sends after an observed shell-tool start. It requires one user message and the new reply in that same turn, with no interruption or second turn. `vendor-steer` applies the same check after an autonomous start. The case reports **not exercised** when its background trigger yields no autonomous turn, or there is no trigger for that provider.
