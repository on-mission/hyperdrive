# Contributing to Hyper

Use Node from `.nvmrc`, the pnpm version pinned in `package.json`, and Rust.
On Linux, the test Keeper reaper and the standard suite's process listing require `ps` from `procps`, which slim images such as `debian:12` omit.

```sh
corepack enable
pnpm install --frozen-lockfile
cargo build --locked --release --manifest-path keeper/Cargo.toml
HYPER_KEEPER_TEST_BINARY="$PWD/keeper/target/release/hyper-keeper" pnpm run check
```

Use synthetic fixtures for provider tests and keep local account data and recordings out of commits. For release PRs after the initial publish, update the library and all five Keeper packages to the same version and update the changelog. The release candidate must pass the platform checks before promotion.

For a distributable Keeper build, run `node npm/keeper.mjs build <platform-arch>`
from the repository root. It builds the locked release target and remaps local
compiler source paths before packaging. Run Keeper tests for that target on its
native platform, then use `node npm/keeper.mjs assemble` to stage its npm files.

## How CI runs here

CI on this repository starts no runner until a maintainer has run the checks locally:

1. A maintainer reviews the pull request, checks out its head, and runs `scripts/pr-checks.sh --post`. The script runs `pnpm run check` and the Keeper's `cargo test`. If they pass, it posts a comment whose first line is `## PR checks — passed at <sha>`, and re-runs CI runs that stopped at the gate.
2. The maintainer adds the `ci` label. Only people with triage access or more can add labels.
3. CI's `gate` job checks for that comment at the PR's current head, posted by a login in the `CI_APPROVERS` repository variable. The other jobs wait for the gate. A new push needs a new comment.

Without the label, every job is skipped. Workflows on pull requests from outside contributors also wait for a maintainer's approval, which is a repository setting. Release candidates work the same way with the `release` label in place of `ci`. CodeQL runs on labelled pull requests and once a week on `main`. The repository variable `GLOBAL_ACTIONS_KILL_SWITCH` set to `true` skips every job in every workflow.
