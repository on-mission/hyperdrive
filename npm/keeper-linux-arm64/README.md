# @on-mission/hyperdrive-keeper-linux-arm64

The Keeper executable for [`@on-mission/hyperdrive`](https://www.npmjs.com/package/@on-mission/hyperdrive) on Linux arm64, at `bin/hyper-keeper`. `@on-mission/hyperdrive` lists this package as an optional dependency and finds the executable here when `keeperBinary` is not passed.

The executable is statically linked against musl, so it does not depend on the system C library.
