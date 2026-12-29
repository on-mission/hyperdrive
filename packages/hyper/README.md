# Hyperdrive

Hyperdrive (Hyper for short) is a TypeScript library for running coding agents: Claude Code, Codex, Cursor, Grok CLI and Antigravity. You start agents, send them messages, answer their questions and read everything they say through one API, whichever one you use. Agents keep running when your program exits, and you can pick them up again later.

## Install

You need **Node.js 24 or later**, which includes npm. If `node --version` shows an older version or nothing, get it from [nodejs.org](https://nodejs.org/en/download): there are installers for Windows and macOS, and on Linux the page gives the commands to run. The version in a Linux distribution's own packages may be too old.

```sh
npm install @on-mission/hyperdrive
```

You also need:

- **macOS** (Apple silicon or Intel), **Linux** (x64 or arm64) or **Windows** (x64). Some agents support [fewer systems](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/docs/providers.md#platforms).
- **At least one agent, installed and signed in.** Hyper runs the agents already on your machine, under your own account. For the quickstart, install the [Codex CLI](https://developers.openai.com/codex/cli) and sign in with `codex login`.
- **For Claude and Cursor, their SDK too.** Hyper downloads it when you call `install()`; you don't add it to your project. Without it, calls fail with `Claude Agent SDK is not installed.` or `Cursor SDK is not installed.` See [Install the Claude or Cursor SDK](https://github.com/on-mission/hyperdrive/blob/main/docs/getting-started.md#install-the-claude-or-cursor-sdk).

## Quickstart

```ts
import { codex, createSessionManager } from '@on-mission/hyperdrive'

const manager = await createSessionManager({
  dataDirectory: './hyper-data',
  providers: [codex({ clientName: 'my-app' })]
})
const { status } = await manager.status({ providerId: 'codex' })
if (status === 'not-installed' || status === 'not-signed-in') {
  await manager.close()
  throw new Error(`Codex is ${status}.`)
}

const { models } = await manager.listCatalogue({ providerId: 'codex' })
const { sessionId } = await manager.startSession({
  provider: 'codex',
  folder: process.cwd(),
  model: (models.find(model => model.recommended) ?? models[0]!).id,
  text: 'What does this project do?'
})

const finished = Promise.withResolvers<void>()
await manager.subscribe({ sessionId, after: null }, entry => {
  if (entry.type === 'text.delta') process.stdout.write(entry.text)
  if (entry.type === 'text.completed') console.log()
  if (entry.type === 'turn.completed') finished.resolve()
})
await finished.promise
await manager.close()
```

Save it as `quickstart.mts` and run `node quickstart.mts`. The package is ESM only: to use a `.ts` or `.js` file instead, set `"type": "module"` in your `package.json`, which `npm init -y` doesn't do.

If Codex is `not-installed` or `not-signed-in`, install or sign in to it first. [Hyper can do both for you](https://github.com/on-mission/hyperdrive/blob/main/docs/getting-started.md#check-that-it-is-ready).

For another agent, import its factory and use its provider id:

| Agent | Import | Provider id |
| --- | --- | --- |
| Codex | `codex` | `codex` |
| Claude Code | `claude` | `claude` |
| Cursor | `cursor` | `cursor` |
| Grok CLI | `grok` | `grok-cli` |
| Antigravity | `antigravity` | `antigravity` |

## Learn more

- [Getting started](https://github.com/on-mission/hyperdrive/blob/main/docs/getting-started.md): sessions, streaming, approvals, reattaching, history, usage and errors.
- [API reference](https://github.com/on-mission/hyperdrive/blob/main/docs/api/README.md): every exported function and type.
- [Writing a provider](https://github.com/on-mission/hyperdrive/blob/main/docs/writing-a-provider.md): add an agent Hyper doesn't know.
- [Provider support](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/docs/providers.md): what works with each agent.
- [Manifesto](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/MANIFESTO.md): what Hyper is for, and what it will never do.
- [Changelog](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/CHANGELOG.md)

## What Hyper leaves to you and the agent

Hyper passes on what the agent says, word for word, and what you send, unchanged. It adds no security layer: the agent decides what it may do and when to ask, and Hyper brings the question to you.

## Contributing

See [CONTRIBUTING.md](https://github.com/on-mission/hyperdrive/blob/main/CONTRIBUTING.md) for setup and checks. The library is in `packages/hyper`, the process that keeps agents running is in `keeper` (Rust), and a command-line tool is in `apps/hyper-cli`. The [public interface](https://github.com/on-mission/hyperdrive/blob/main/design/keeper/PUBLIC-INTERFACE.md) records the detailed behavior of every call.

## License

[MIT](https://github.com/on-mission/hyperdrive/blob/main/LICENSE)
