# @on-mission/hyperdrive-keeper-win32-x64

The Keeper executable for [`@on-mission/hyperdrive`](https://www.npmjs.com/package/@on-mission/hyperdrive) on Windows x64, at `bin/hyper-keeper.exe`. `@on-mission/hyperdrive` lists this package as an optional dependency and finds the executable here when `keeperBinary` is not passed.

The executable is unsigned, so Windows 11 Smart App Control blocks it where Smart App Control is on; apps that bundle the Keeper sign their own copy.
