# Saved-format samples

These folders are immutable synthetic stores. Each contains the same binding,
resume handle, command bytes, settled body, display batch, raw frame, and later
notice. The test reads disposable copies.

- `v3-node` was written by c95519bf under Node 24.14.1 (V8 wire 15).
- `v3-electron` was written by c95519bf under stock Electron 45.6.1 in Node
  mode (V8 wire 16). A runtime that predates this wire version explicitly
  refuses the unreadable binding.
- `v4-portable` was written by the portable writer with its switch enabled in
  a disposable source copy.
- `corrupt-cell` is a copy of `v3-node` with its raw BLOB replaced by the two
  bytes `ff10`. The display batch and the later notice remain readable.

Run `generate.mts <source-root> <new-fixture-directory>` with the chosen
runtime and the source checkout's TypeScript loader to reproduce the logical
sample. Keep the files from each release as written so later readers can
demonstrate compatibility against the original bytes.
