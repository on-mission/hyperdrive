# @on-mission/hyperdrive-keeper-darwin-arm64

The Keeper executable for [`@on-mission/hyperdrive`](https://www.npmjs.com/package/@on-mission/hyperdrive) on macOS arm64, at `bin/hyper-keeper`. `@on-mission/hyperdrive` lists this package as an optional dependency and finds the executable here when `keeperBinary` is not passed.

The executable carries the linker's ad-hoc signature only; apps that bundle the Keeper sign their own copy.
