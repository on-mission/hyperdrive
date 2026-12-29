# Changelog

All notable changes to `@on-mission/hyperdrive` and its Keeper packages. The project follows [Semantic Versioning](https://semver.org); while on 0.x, a breaking change raises the minor version.

## Unreleased

Breaking changes to names. Saved sessions are unchanged and need no migration.

- `startSession()`, `send()` and `ask()` take `prompt` instead of `text`.
- Every call that took `providerId` takes `provider`.
- A message's role is `role` everywhere: on `send()` and `startSession()` (was `kind`), on `message.user` and `message.queued` entries (was `kind`), on conversation messages (was `messageKind`), and on the prompts a provider receives (was `kind`). `support.messageKinds` is `support.messageRoles`, and `support.images.kinds` is `support.images.roles`.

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
