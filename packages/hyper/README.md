<img src="https://raw.githubusercontent.com/on-mission/hyperdrive/main/docs/assets/hyperdrive-title-small.gif" width="100%" alt="Hyperdrive">

# Hyperdrive

Hyperdrive (Hyper for short) is a TypeScript library for running coding agents: Claude Code, Codex, Cursor, Grok CLI and Antigravity. You start agents, send them messages, answer their questions and read everything they say through one API, whichever one you use. Agents keep running when your program exits, and you can pick them up again later.

[Still image](https://raw.githubusercontent.com/on-mission/hyperdrive/main/docs/assets/hyperdrive-title.png)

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

<img src="https://raw.githubusercontent.com/on-mission/hyperdrive/main/docs/assets/hyperdrive-plugged-in.png" width="100%" alt="Four coding harnesses plugged into Hyperdrive">

## The API

You open a **manager** on a folder and give it the **providers** you want. The manager starts **sessions**: each is one conversation with one agent. You send messages, and everything that happens arrives as **entries** in a log, which you can follow live or read back.

- [Setup and providers](#setup-and-providers)
- [Sessions](#sessions)
- [Streaming and reading](#streaming-and-reading)
- [Approvals and questions](#approvals-and-questions)
- [Carrying a conversation](#carrying-a-conversation)
- [Detach, close and come back](#detach-close-and-come-back)
- [Usage and limits](#usage-and-limits)
- [Errors](#errors)
- [Your own tools](#your-own-tools)
- [Goals](#goals)
- [Background work](#background-work)

This is every call, by topic. `// →` shows what a call returns, often shortened. Not every agent can do everything: a call an agent has no support for throws `unsupported-by-provider`, and [provider support](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/docs/providers.md) lists what works where.

<!-- The names the snippets share. `docs:check` compiles this page as one program.
```ts
import type { TurnId } from '@on-mission/hyperdrive'
declare const runId: string
declare const code: string
declare const model: string
declare const claudeModel: string
declare const commandId: string
declare const messageId: string
declare const lastEntryId: string
declare const turnId: TurnId
declare const approvalId: string
declare const choiceId: string
declare const questionId: string
declare const question: { id: string }
declare const server: string
declare const uri: string
declare const workId: string
declare const otherWorkId: string
```
-->

### Setup and providers

Import a factory for each agent. Everywhere else you use its provider id.

| Agent | Import | Provider id |
| --- | --- | --- |
| Codex | `codex` | `codex` |
| Claude Code | `claude` | `claude` |
| Cursor | `cursor` | `cursor` |
| Grok CLI | `grok` | `grok-cli` |
| Antigravity | `antigravity` | `antigravity` |

```ts
import { antigravity, claude, cursor, grok } from '@on-mission/hyperdrive'

// Open Hyper on a folder. This starts no agent and no work.
const all = await createSessionManager({
  dataDirectory: './all-agents',
  providers: [
    codex({ clientName: 'my-app' }),
    claude({ clientName: 'my-app', dataDirectory: './all-agents' }),
    cursor({ clientName: 'my-app', dataDirectory: './all-agents' }),
    grok({ clientName: 'my-app' }),
    antigravity({ clientName: 'my-app' })
  ]
})
```

```ts
// Is it installed, signed in and new enough? Asked fresh each time.
await manager.status({ providerId: 'codex' })
// → { status: 'ready', email, plan, … } or { status: 'not-installed' }, …

// How it can be installed and signed in to on this machine. Changes nothing.
await manager.setup({ providerId: 'codex' })
// → { offer, signIn, … }

// Run the vendor's installer. For Claude and Cursor, also fetch the SDK.
await manager.install({ providerId: 'codex' })
// → { outcome: 'started', run }, 'not-needed' or 'not-offered'

// Stop an install that is running.
await manager.cancelInstall({ providerId: 'codex', runId })

// Is there a newer version of the vendor's tool?
await manager.checkForUpdate({ providerId: 'codex' })
// → { current, latest, available }, or null when the provider can't say

// Start the vendor's sign-in and get what the person must open.
await manager.startSignIn({ providerId: 'codex' })
// → { url, code?, finished }

// Hand over a code the vendor asks for after the link was opened.
await manager.submitSignIn({ providerId: 'claude', inputs: { code } })

// The models this account can use, and each model's settings.
await manager.listCatalogue({ providerId: 'codex', refresh: true })
// → { models, defaultModelId?, … }

// The agent's own slash commands and skills, for a session or for a folder.
await manager.listCommands({ sessionId })
await manager.listCommands({ providerId: 'codex', folder: process.cwd() })
// → { commands, raw }
```

You can also [write your own provider](https://github.com/on-mission/hyperdrive/blob/main/docs/writing-a-provider.md). Any object that fits the `Provider` interface works.

### Sessions

```ts
// Start a conversation with its first message.
await manager.startSession({
  provider: 'codex',
  folder: process.cwd(),
  model,
  text: 'Fix the failing tests.',
  appendSystemPrompt: 'Keep changes small.', // added to the agent's own prompt
  mcpServers: [{ name: 'docs', command: 'docs-mcp', args: [], env: null }],
  images: [{ path: '/tmp/screenshot.png' }]
})
// → { sessionId }

// Send a message. It starts a turn, or waits for the running one to end.
await manager.send({ sessionId, text: 'Now update the changelog.' })
// → 'queued'

// Act now: steer the running turn, answer the open question, or start a turn.
await manager.send({ sessionId, text: 'Skip the docs folder.', queue: false })
// → 'steered', 'answered', 'handed-over' or 'started'

// Interrupt the running turn. The session stays usable.
await manager.stop({ sessionId, commandId })
// → 'stopped' or 'idle'

// Let waiting messages go again after a stop or a reopen.
await manager.releaseQueue({ sessionId, commandId })
// → 'released' or 'idle'

// Ask the agent to carry on a turn that was cut off, with no new message.
await manager.continueTurn({ sessionId })
// → 'handed-over' or 'started'

// Change the model or its settings, such as effort or permission level.
await manager.changeSelection({ sessionId, model, settings: { effort: 'high' } })
// → { model, settings }

// One session's current state.
await manager.getSession({ sessionId })
// → { state: 'idle' | 'working' | 'waiting' | 'failed', openApprovalIds, … }

// Every saved session.
await manager.listSessions()

// Stop a session's agent, and delete the session with its saved history.
await manager.deleteSession({ sessionId })
```

`commandId` is an id you pick, for example with `createId()`. Repeating a call with the same one never does the work twice. Most calls accept it.

### Streaming and reading

```ts
// Replay the log from a point, then keep following it live.
// `after` is an entry id, null for the start, or 'end' for new entries only.
const unsubscribe = await manager.subscribe(
  { sessionId, after: null },
  entry => console.log(entry.type)
)
unsubscribe()

// Follow only some types, or add the agent's own messages exactly as sent.
await manager.subscribe(
  { sessionId, after: 'end', types: ['text.delta', 'turn.completed'] },
  entry => console.log(entry.type)
)
await manager.subscribe({ sessionId, after: 'end', raw: true }, entry => {
  if (entry.type === 'raw') console.log(entry.frame)
})

// Read the last 20 messages with the entries around them, then page back.
await manager.read({ sessionId, messages: 20 }, entry => console.log(entry.type))
await manager.read(
  { sessionId, messages: 20, before: messageId },
  entry => console.log(entry.type)
)
// → { older, newer }

// The conversation as turns, one at a time: what was asked, the final answer.
for await (const part of manager.readTurns({ sessionId })) console.log(part.kind)

// The whole conversation in memory: messages, answers and tool calls.
await manager.readConversation({ sessionId })
// → { items, turns }
```

### Approvals and questions

Requests arrive as `approval.requested` and `question` entries, with the agent's original attached. Hyper never answers for the person.

```ts
// Answer an approval with one of the choices the agent offered.
await manager.answerApproval({ sessionId, approvalId, choiceId, commandId })
// → { outcome }

// Answer everything the agent asked, in one go, by question id.
await manager.answerQuestion({
  sessionId,
  questionId,
  answers: { [question.id]: { options: ['Yes'] } }
})
// → { outcome: 'answered', … }

// Say that no answer is coming.
await manager.declineQuestion({ sessionId, questionId })
// → { outcome: 'declined', … }
```

### Carrying a conversation

**Resuming needs no call of its own.** Send to a saved session, and its agent starts again in the same conversation.

```ts
// Copy a conversation into a new session, up to a turn or as it stands now.
await manager.forkSession({ sessionId, throughTurn: turnId })
// → { sessionId, ephemeral }

// Go back to a message. Its turn, and all after it, leave the conversation.
await manager.restoreTo({ sessionId, at: { messageId } })
// → { restoredMessageText, … }

// Replace the turns before a message with a summary, and carry on.
// `direction: 'down'` replaces that message's turn and those after it.
await manager.summarize({ sessionId, direction: 'up', at: { messageId } })
// → { summary, … }

// Only write a summary. The conversation doesn't change.
await manager.summarizeRange({ sessionId, below: { messageId }, words: 200 })
// → { text }

// Ask the agent to shrink its own context, its own way.
await manager.compact({ sessionId })
// → { outcome, … }

// Send a message, and wait for the answer as text.
await manager.ask({ sessionId, text: 'Which files did you change?' })
// → the answer
```

Moving to another provider takes the text that tells the new agent what happened so far:

```ts
import { formatHandoff } from '@on-mission/hyperdrive'

// What a move would carry over. Changes nothing.
await manager.planSwitch({ sessionId, provider: 'claude' })
// → { mode, fromTurn, toTurn, … }

// Write that text. Long conversations are shortened. Changes nothing.
const handoff = await manager.handoff({ sessionId, provider: 'claude' })
// → { text, throughEventId, … }

// Move the conversation, with that text or your own.
await manager.switchSession({
  sessionId,
  provider: 'claude',
  model: claudeModel,
  handoff: handoff.text,
  throughEventId: handoff.throughEventId
})
// → { delivery, … }

// Or build the text yourself, from the turns you pick and your own limits.
const parts = []
for await (const part of manager.readTurns({ sessionId })) parts.push(part)
formatHandoff(parts, { limits: { messageChars: 10_000, lastTurns: 200 } })
// → { text, included, leftOut }
```

### Detach, close and come back

```ts
// Let go of the folder, and leave the agents running in the background.
await manager.detach()

// Take them back: open the same folder, in this program or a new one.
const reopened = await createSessionManager({
  dataDirectory: './hyper-data',
  providers: [codex({ clientName: 'my-app' })]
})
await reopened.subscribe({ sessionId, after: lastEntryId }, entry =>
  console.log(entry.type)
)

// When each session's last turn ran, and whether it was cut off.
await reopened.leftAtOpen()
// → [{ sessionId, lastTurn: { startedAt, endedAt, cutOffAt } }]

// Restart one session's agent, after a failure that offers it.
await reopened.restartAgent({ sessionId })

// Stop every agent, but stay open.
await reopened.stopEverything()

// Stop every agent, and let go of the folder.
await reopened.close()
```

Opening a folder never starts work, and a detached agent has no time limit.

```ts
import {
  connectSessionManager,
  serveSessionManager,
  storesToMigrate,
  takeoverCompatibility
} from '@on-mission/hyperdrive'

// Let other processes on this machine use the same manager.
const served = await serveSessionManager(manager)
// → { port, endpointFile, close }

// In the other process: a manager without `close` and `detach`.
await connectSessionManager({ dataDirectory: manager.dataDirectory })

// Before you update Hyper: what the running agents use, what a release can take
// over, and which saved sessions it will upgrade when it opens the folder.
await manager.versionsInUse()
takeoverCompatibility()
storesToMigrate('./hyper-data')
```

### Usage and limits

```ts
import { summarizeUsage } from '@on-mission/hyperdrive'
import { builtInProviders } from '@on-mission/hyperdrive/providers'

// How much of the plan is used, asked now.
await manager.planLimits({ providerId: 'codex' })
// → { plan, windows, credits, raw }, or null when there are none to report

// Everything the person used, from the agents' own files, in Hyper or not.
await manager.usageHistory({ timeZone: 'UTC' })
// → { rows, hourly, sources, … }

// Totals for the sessions Hyper ran. Reads their whole history.
const now = Date.now()
await summarizeUsage({
  manager,
  since: now - 7 * 24 * 60 * 60 * 1000,
  now,
  providers: builtInProviders
})
// → { totals, groups, … }
```

`readProviderStatus`, `readProviderLimits` and `checkForUpdate` do the same account checks without a manager. For one conversation's usage, see [Check usage](https://github.com/on-mission/hyperdrive/blob/main/docs/getting-started.md#check-usage).

### Errors

```ts
import { describeFailure, HyperFailure } from '@on-mission/hyperdrive'

try {
  await manager.send({ sessionId, text: 'Continue.' })
} catch (error) {
  // Every failed call throws one kind of error.
  if (error instanceof HyperFailure) {
    error.kind // 'signed-out', 'limit-reached', 'not-installed', …
    error.resetsAt // when the limit resets, if the agent said
    error.raw // the agent's own error, unchanged, if there was one
  }

  // Any error as plain data, for a log line.
  describeFailure(error)
  // → { kind, message, cause, stack }
}
```

A turn that fails later doesn't throw. It arrives as a `turn.completed` entry with the outcome `failed`.

### Your own tools

```ts
import { z } from 'zod'

// Give agents tools that run in your app.
const withTools = await createSessionManager({
  dataDirectory: './tools-data',
  providers: [codex({ clientName: 'my-app' })],
  hostTools: {
    name: 'my-app',
    helpers: 'allow', // sub-agents may use them too
    tools: [
      {
        name: 'search',
        description: 'Search the notes.',
        input: z.object({ query: z.string() })
      }
    ],
    call: async ({ tool, input }) => ({ text: `${tool} found ${input.query}` })
  }
})

// Choose which of them a session's agent can use.
await withTools.setHostTools({ sessionId, hostTools: ['search'] })
// → { changed, applies: 'now' | 'next-message' }

// Read a page that an MCP tool wants to show the person.
await manager.readResource({ sessionId, server, uri })
// → { contents, raw }

// Let that page call a tool. The model doesn't see it.
await manager.callTool({ sessionId, server, tool: 'refresh', arguments: {} })
// → { content, raw }
```

### Goals

The agent keeps working until it judges the goal met.

```ts
// Give it a goal, with a token budget where the agent takes one.
await manager.setGoal({ sessionId, objective: 'All tests pass.' })

// Keep the goal, but stop pursuing it. Then pursue it again.
await manager.pauseGoal({ sessionId })
await manager.resumeGoal({ sessionId })

// Drop it.
await manager.clearGoal({ sessionId })
```

### Background work

Tasks, schedules and queued messages that the agent itself is holding.

```ts
// What it is holding.
await manager.listWork({ sessionId })
// → { work }

// One task's output.
await manager.readWorkOutput({ sessionId, workId })
// → { output, … }

// Cancel one item, or everything.
await manager.cancelWork({ sessionId, workId })
await manager.cancelAllWork({ sessionId })

// The agent's own queued messages: reorder, rewrite, or start one now.
await manager.reorderWork({ sessionId, workIds: [otherWorkId, workId] })
await manager.editWork({ sessionId, workId, text: 'Run the linter first.' })
await manager.startWork({ sessionId, workId })
```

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
