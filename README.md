# Hyper

Hyper runs coding-agent sessions across providers. The TypeScript manager uses the Rust Keeper to own agent processes and record their work. See the [Hyper package](packages/hyper/README.md) for the API and the `hyper` command in `apps/hyper-cli`.

Install with `npm install @on-mission/hyperdrive`.

Use the Node version in `.nvmrc` and the pnpm version pinned in `package.json`.

```sh
corepack enable
pnpm install
cargo build --release --manifest-path keeper/Cargo.toml
pnpm run check
```


See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and building a Keeper release binary.

## Hyper modules

Paths below are under `packages/hyper/src/`.

- `events/` defines session events, identifiers, and shared schemas.
- `platform/` handles processes, executables, filesystem access, and shell environments.
- `keeper/` connects to the Rust Keeper and decodes its wire protocol and ordered record.
- `providers/` contains the provider contract, shared services, built-in roster, and harness implementations.
- `host/` owns agent attachment, replay, session storage, and the command ledger.
- `conversation/` works with conversation history, forks, summaries, restores, and switches.
- `usage/` reads and summarizes usage from session history and harness records.
- `manager/` implements the public session manager, operation routing, and consumer tools.
- `endpoint/` serves the session API and connects local clients.
- `standard/` runs the shared provider suite through the public manager.
- `test/` supplies workspace checks and shared test harnesses.
