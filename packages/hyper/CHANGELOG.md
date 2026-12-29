# Changelog

All notable changes to `@on-mission/hyperdrive` and its Keeper packages. The project follows [Semantic Versioning](https://semver.org); while on 0.x, a breaking change raises the minor version.

## Unreleased

- `status()` for Claude reports `not-installed` when the provider has no `dataDirectory`, instead of ready. Starting a session already failed then, because Hyper runs the Claude Agent SDK from that folder.

## 0.1.1

- Restoring a long conversation no longer blocks the host: history is read once, in time-sliced pages, and the handoff text is built only when a fresh restore needs it.
- Listing sessions is much faster for busy sessions and sessions with many past incarnations: a view reads only what it shows, and the walk over past incarnations is cached until the conversation changes.
- Antigravity usage history lists its databases in parallel and fingerprints each once, so a cached read takes well under a second.
- Detaching, removing an agent during startup, and failed replacements now close each Keeper connection and store exactly once, and still run a requested stop.
- `@on-mission/hyperdrive/package.json` is exported.
- Keeper builds are pinned to Rust 1.100.1, and checkouts keep LF line endings on every platform.

## 0.1.0

The first published release.

- Available as `@on-mission/hyperdrive`, with a default namespace import and named exports.
- One session manager for local coding-agent harnesses: Claude Code, Codex, Cursor, Grok and Antigravity.
- The Keeper sidecar holds each agent and records what it says, so a manager can detach, close or crash and reattach without stopping the agent.
- Prebuilt Keeper binaries for macOS (arm64, x64), Linux (x64, arm64, static musl) and Windows (x64), installed as optional platform packages and found without configuration.
