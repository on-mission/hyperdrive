# Changelog

All notable changes to `@on-mission/hyperdrive` and its Keeper packages. The project follows [Semantic Versioning](https://semver.org); while on 0.x, a breaking change raises the minor version.

## 0.1.0

The first published release.

- Available as `@on-mission/hyperdrive`, with a default namespace import and named exports.
- One session manager for local coding-agent harnesses: Claude Code, Codex, Cursor, Grok and Antigravity.
- The Keeper sidecar holds each agent and records what it says, so a manager can detach, close or crash and reattach without stopping the agent.
- Prebuilt Keeper binaries for macOS (arm64, x64), Linux (x64, arm64, static musl) and Windows (x64), installed as optional platform packages and found without configuration.
