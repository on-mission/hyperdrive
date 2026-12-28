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
