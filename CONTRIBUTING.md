# Contributing to Hyper

Use the Node version in `.nvmrc` and the pnpm version in `package.json`.
`pnpm run verify` requires Rust and Cargo. Install them through rustup,
which uses `rust-toolchain.toml` to select the pinned toolchain.
On Linux, install `procps` for `ps`. The test Keeper reaper and the
standard suite's process listing use it.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm run verify
```

Verification checks the existing lockfile and installation, runs lint,
type-checking and Keeper tests, builds the workspace and Keeper, then runs
Hyper and CLI tests with the Keeper it just built. For a JS-only inner loop,
run `pnpm run verify --fast`. It skips Cargo and reuses the existing release
Keeper binary. Add `--report <file>` to write a JSON summary.
On Linux, use `pnpm run verify --linux` as a non-root user to add the Linux
skip guard and mutation checks. Commit tracked changes
and keep untracked files out of `packages/hyper/src` first. Mutations run in
a disposable checkout with dependencies installed from the local pnpm store.

`HYPER_KEEPER_TEST_BINARY` overrides Keeper discovery for offline Vitest
commands. The verify command sets it itself. `HYPER_KEEPER_BINARY` overrides
the Keeper used by the opt-in signed-in standard suite. On Windows, use
the `.exe` file and PowerShell assignment for manual overrides, for example
`$env:HYPER_KEEPER_TEST_BINARY = "$PWD/keeper/target/release/hyper-keeper.exe"`.
The setup and verify commands above work in PowerShell as written.

Use synthetic fixtures for provider tests and keep local account data and
recordings out of commits. See the [standard suite guide](packages/hyper/src/standard/README.md)
for offline tests, cross-release takeover and the opt-in signed-in suite.

For release PRs, update the library and all five Keeper packages to the
same version and update the changelog. The release candidate must pass
the platform checks before promotion.

For a distributable Keeper, run `node npm/keeper.mjs build <platform-arch>`
from the root. It builds the locked release target with remapped compiler
paths. Run the Keeper tests for that target on its native platform, then
stage the package with:

```sh
node npm/keeper.mjs assemble <platform-arch> <keeper-binary> <output-directory>
```

Use the executable under `keeper/target/<rust-target>/release/` as
`<keeper-binary>`. Its name is `hyper-keeper.exe` on Windows and
`hyper-keeper` elsewhere.

## Source layout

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

## Docs

The guides are in `docs/`. `pnpm run docs:check`, which is part of
`type-check`, type-checks every TypeScript sample in them and in the README,
and checks their links to files. Two things are generated: `docs/api`, from the
types and their comments, and `packages/hyper/README.md`, the page npm shows,
from the root README. The check fails when either is out of date. After changing
a source, run `pnpm run docs:write` and commit the result.

## How CI runs here

CI on this repository starts no runner until a maintainer has run the checks locally:

1. A maintainer reviews the pull request, checks out its head, and runs `scripts/pr-checks.sh --post`. The script installs from the frozen lockfile and runs `pnpm run verify`. If it passes, it posts a comment whose first line is `## PR checks — passed at <sha>`, and re-runs CI runs that stopped at the gate.
2. The maintainer adds the `ci` label. Only people with triage access or more can add labels.
3. CI's `gate` job checks for that comment at the PR's current head, posted by a login in the `CI_APPROVERS` repository variable. The other jobs wait for the gate. A new push needs a new comment.

Without the label, every job is skipped. Workflows on pull requests from outside contributors also wait for a maintainer's approval, which is a repository setting. Release candidates work the same way with the `release` label in place of `ci`. CodeQL runs on labelled pull requests and once a week on `main`. The repository variable `GLOBAL_ACTIONS_KILL_SWITCH` set to `true` skips every job in every workflow.
