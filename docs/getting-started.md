# Getting started

This guide walks through one program, from installing Hyper to handling errors. The samples build on each other, in order.

- [Install](#install)
- [Pick a provider](#pick-a-provider)
- [Check that it is ready](#check-that-it-is-ready)
- [Install the Claude or Cursor SDK](#install-the-claude-or-cursor-sdk)
- [Start a session](#start-a-session)
- [Stream the reply](#stream-the-reply)
- [Send more messages](#send-more-messages)
- [Stop a turn](#stop-a-turn)
- [Answer approvals](#answer-approvals)
- [Answer questions](#answer-questions)
- [Leave agents running and come back](#leave-agents-running-and-come-back)
- [Read history](#read-history)
- [Check usage](#check-usage)
- [Handle errors](#handle-errors)
- [Ship Hyper in your app](#ship-hyper-in-your-app)

## Install

You need **Node.js 24 or later**, which includes npm. If `node --version` shows an older version or nothing, get it from [nodejs.org](https://nodejs.org/en/download): there are installers for Windows and macOS, and on Linux the page gives the commands to run. The version in a Linux distribution's own packages may be too old.

```sh
npm install @on-mission/hyperdrive
```

Hyper runs on macOS, Linux (x64 or arm64) and Windows (x64).

The package is ESM only. Set `"type": "module"` in your `package.json`, which `npm init -y` doesn't do, or name your file `.mts` or `.mjs`.

npm also installs a small program called the Keeper for your system. Hyper starts one beside each agent, and it is what keeps the agent running when your program exits. It is an optional dependency, so don't install with `--omit=optional`.

If you bundle your app, or run it in Electron, Bun or Deno, see [Ship Hyper in your app](#ship-hyper-in-your-app).

## Pick a provider

A **provider** connects Hyper to one agent program. Five are built in:

| Import | Provider id | You install | Sign in with |
| --- | --- | --- | --- |
| `codex` | `codex` | [Codex CLI](https://developers.openai.com/codex/cli) | `codex login` |
| `claude` | `claude` | [Claude Code](https://code.claude.com/docs/en/setup), plus its SDK (below) | `claude auth login` |
| `grok` | `grok-cli` | [Grok CLI](https://docs.grok.com/build/overview) | `grok login` |
| `antigravity` | `antigravity` | [Antigravity CLI](https://antigravity.google/docs/install/) | the Antigravity app, or Hyper |
| `cursor` | `cursor` | [Cursor SDK](https://cursor.com/docs/sdk) (below) | Hyper |

Agents run under the account you signed in with. Hyper removes API keys and server addresses from the agent's environment, so an API key in your shell isn't used.

Create a **session manager** with the providers you want:

```ts
import {
  claude,
  codex,
  createSessionManager,
  HyperFailure
} from '@on-mission/hyperdrive'

const dataDirectory = './hyper-data'
const providers = [
  codex({ clientName: 'my-app' }),
  claude({ clientName: 'my-app', dataDirectory })
]
const hyper = await createSessionManager({ dataDirectory, providers })
```

The data folder holds your sessions and their history. One manager at a time can use it. `clientName` is the name your app gives the agent's vendor.

Providers differ in what they can do. [Provider support](../packages/hyper/docs/providers.md) has the details, and `support` on each provider object says the same in code.

## Check that it is ready

Do this before you list models or start a session. On a machine without the agent, those calls throw `not-installed`.

```ts
const { status } = await hyper.status({ provider: 'codex' })
if (status === 'not-installed') {
  const { offer } = await hyper.setup({ provider: 'codex' })
  console.log(offer.offered ? offer.method.command : offer.reason)

  const install = await hyper.install({ provider: 'codex' })
  if (install.outcome === 'started') console.log(await install.run.result)
}
if (status === 'not-signed-in') console.log('Run: codex login')
```

`setup()` describes the steps and changes nothing. `install()` runs the install on this machine, so a real app shows the person the offer first. After an install, ask for the status again: the person may still need to sign in. `startSignIn()` starts a sign-in from your app.

## Install the Claude or Cursor SDK

Hyper runs these two through their vendor's SDK, an extra npm package. The other providers need no extra package.

| Provider | Extra package | Error when it's missing |
| --- | --- | --- |
| `claude` | `@anthropic-ai/claude-agent-sdk` 0.3.337, besides Claude Code itself | `Claude Agent SDK is not installed.` |
| `cursor` | `@cursor/sdk` 1.6.1 | `Cursor SDK is not installed.` |

Don't add the package to your own project: Hyper doesn't look there. Instead, pass `dataDirectory` to the provider, as in the first sample, and call `install()`. It downloads the version Hyper needs from the npm registry into that folder:

```ts
const claudeStatus = await hyper.status({ provider: 'claude' })
if (claudeStatus.status === 'not-installed') {
  const install = await hyper.install({ provider: 'claude' })
  if (install.outcome === 'started') console.log(await install.run.result)
}
```

Wait for `run.result` before you use the provider. It is `{ outcome: 'installed' }` when the install worked. You need this once per data folder, and again when a new Hyper release needs a newer SDK. If Claude Code itself is missing, this installs it too.

For Cursor, use `cursor({ clientName: 'my-app', dataDirectory })` and the id `cursor`.

Without the SDK, calls such as `listCatalogue()` throw a `HyperFailure` with the kind `not-installed` and the message in the table. If you leave out `dataDirectory`, starting a session throws the same error, even after an install.

## Start a session

A **session** is one conversation with one agent, in one folder. Starting it sends the first message.

```ts
const { models, defaultModelId } = await hyper.listCatalogue({
  provider: 'codex'
})
const model = defaultModelId ?? models[0]?.id
if (model === undefined) throw new Error('Codex listed no models.')

const { sessionId } = await hyper.startSession({
  provider: 'codex',
  folder: process.cwd(),
  model,
  prompt: 'Summarize this project in one paragraph.'
})
```

Keep the `sessionId`. It's how you refer to the session from now on, also after a restart. `listSessions()` returns every session in the data folder.

A model that isn't in the list still works if the agent accepts it. `defaultModelId` is the model the agent itself starts with, when it names one. Each model's `options` list settings such as reasoning effort and permission level. Pass your choices as `settings`, by option id.

## Stream the reply

`subscribe()` gives you everything that has happened in the session, then everything new as it happens.

```ts
let lastEntryId: string | null = null

const unsubscribe = await hyper.subscribe({ sessionId, after: null }, entry => {
  lastEntryId = entry.id
  switch (entry.type) {
    case 'text.delta':
      process.stdout.write(entry.text)
      break
    case 'tool.started':
      console.log(`\n[${entry.name}] ${entry.subject ?? ''}`)
      break
    case 'turn.completed':
      console.log(`\nTurn ${entry.outcome}.`)
      if (entry.outcome === 'failed') console.log(entry.error)
      break
  }
})
```

Every entry has an `id`, a `type` and a time, `at`. The ones you'll use most:

| Type | Meaning |
| --- | --- |
| `turn.started`, `turn.completed` | The agent began or ended a **turn**: its work on one message. `outcome` is `completed`, `stopped`, `interrupted` or `failed`. |
| `message.user` | A message the agent was given. |
| `text.delta`, `text.completed` | The agent's reply, in pieces and then whole. |
| `reasoning.delta`, `reasoning.completed` | The agent's thinking, where it shares it. |
| `tool.started`, `tool.output`, `tool.completed` | A command, file change or other tool. |
| `approval.requested`, `question` | The agent is asking for something. |
| `usage` | Tokens used by a turn. A later one for the same turn replaces it. |

`text.completed` holds the whole text of the same `itemId` as the deltas before it. Show it in their place, not after them. An agent that doesn't stream sends only the completed text.

Pass `raw: true` to also receive the agent's own messages, exactly as it sent them.

Don't wait inside the listener for something the agent has yet to do, such as an answer being accepted. The next entry isn't delivered until your listener returns.

## Send more messages

```ts
await hyper.send({ sessionId, prompt: 'Now list the main modules.' })
```

By default a message is **queued**: it starts a turn now if the agent is idle, and otherwise waits for the running turn to end.

To reach the agent while it works, set `queue: false`:

```ts
const route = await hyper.send({
  sessionId,
  prompt: 'Skip the tests folder.',
  queue: false,
  commandId: crypto.randomUUID()
})
console.log(route) // 'steered' if the running turn took it
```

`commandId` is your own id for the call. If you're not sure a send got through, for example because your program crashed, repeat it with the same `commandId`: Hyper never delivers it twice.

To send pictures, add `images: [{ path: '/path/to/picture.png' }]`.

## Stop a turn

```ts
await hyper.stop({ sessionId, commandId: crypto.randomUUID() })
```

This interrupts the running turn. The session stays usable. Messages that were waiting stay held until you send another one or call `releaseQueue()`.

## Answer approvals

The agent decides when it needs permission. Hyper passes you the request with every choice the agent offers, and passes your choice back.

```ts
const approve = (approvalId: string, choiceId: string) =>
  hyper.answerApproval({
    sessionId,
    approvalId,
    choiceId,
    commandId: crypto.randomUUID()
  })

await hyper.subscribe({ sessionId, after: 'end' }, entry => {
  if (entry.type !== 'approval.requested') return
  console.log(entry.subject, entry.choices)

  const once = entry.choices.find(
    choice => choice.effect === 'approve' && choice.scope === 'once'
  )
  if (once) approve(entry.approvalId, once.id).catch(console.error)
})
```

This sample approves everything once. A real app shows `subject` and `choices` to a person. `subject` is a readable summary, such as a command or the files to change, and `request` is the agent's original request.

`after: 'end'` skips everything that already happened. Requests that were open before you subscribed are in `getSession()`, as `openApprovalIds`.

## Answer questions

An agent can also ask questions, several at a time. Answer them together, by question id.

```ts
await hyper.subscribe({ sessionId, after: 'end' }, entry => {
  if (entry.type !== 'question') return

  const answers = Object.fromEntries(
    entry.questions.map(question => {
      const [first] = question.options
      return first === undefined
        ? [question.id, { text: 'You decide.' }]
        : [question.id, { options: [first.label] as [string] }]
    })
  )
  hyper
    .answerQuestion({ sessionId, questionId: entry.questionId, answers })
    .catch(console.error)
})
```

This picks the first option each time. `multiSelect` says whether a question takes several options, and `allowsText` whether it takes typed text. To say that no answer is coming, call `declineQuestion()`.

## Leave agents running and come back

There are two ways to finish with a manager:

- `close()` stops the agents.
- `detach()` leaves them running. They carry on with their work, and the Keeper saves everything they say.

```ts
unsubscribe()
await hyper.detach()
```

Your program can now exit. To take the agents back, open the same data folder, in the same program or a new one:

```ts
const reopened = await createSessionManager({ dataDirectory, providers })

await reopened.subscribe({ sessionId, after: lastEntryId }, entry => {
  console.log(entry.type)
})
```

With `after` set to the last entry you saw, you get what you missed and then what's new. A program that restarts needs to save that id itself.

Good to know:

- **Opening never starts work.** An agent that was working keeps working. Messages that hadn't reached the agent wait until you send another one or call `releaseQueue()`.
- **Open approvals and questions are still open** if the agent is still running.
- **There is no time limit.** A detached agent runs until you stop it, it exits, or the machine restarts. On Windows, signing out ends it too.
- **If an agent stopped,** your next message starts it again on the same conversation.
- **If your program crashes,** the agents keep running, just as after `detach()`.

## Read history

Conversations get long, so read the end first and page back only as far as you need.

```ts
const recent: string[] = []
let oldestMessageId: string | undefined

const page = await reopened.read({ sessionId, messages: 20 }, entry => {
  if (entry.type !== 'message.user' && entry.type !== 'text.completed') return
  oldestMessageId ??= entry.id
  recent.push(entry.text)
})

if (page.older && oldestMessageId !== undefined)
  await reopened.read(
    { sessionId, messages: 20, before: oldestMessageId },
    entry => console.log(entry.type)
  )
```

`messages: 20` returns the last 20 messages, from you or the agent, with the entries around them, oldest first. `older` says whether there is more before them.

`read()` without `messages`, `readTurns()` and `readConversation()` can go through the whole conversation. Use them when you want all of it, such as for an export.

Hyper can also `forkSession()`, `restoreTo()` an earlier turn, `summarize()`, `ask()` a side question that leaves the conversation unchanged, and `switchSession()` to another provider. See the [API reference](api/hyperdrive/type-aliases/SessionManager.md).

## Check usage

`planLimits()` asks how much of the account's plan is used:

```ts
const limits = await reopened.planLimits({ provider: 'codex' })
if (limits === null) console.log('No plan limits reported.')
for (const window of limits?.windows ?? [])
  console.log(window.name, window.usedPercent, window.resetsAt)
```

It returns `null` when the agent reports no plan limits for the account, as with Antigravity on Gemini Enterprise. You can still see the tokens used. For one conversation, read its `usage` entries:

```ts
const usageByTurn = new Map<string, number | null>()

const usagePage = await reopened.read(
  { sessionId, types: ['usage'], entries: 50 },
  entry => {
    if (entry.type === 'usage') usageByTurn.set(entry.turnId, entry.tokens.total)
  }
)
if (usagePage.ready === false) console.log('Not ready yet. Try again later.')
else console.log(usageByTurn)
```

This delivers the newest 50 usage entries, oldest first. Each has a turn's token counts, and its cost when known. If a turn has more than one entry, the latest replaces the earlier ones, so don't add them up. `ready: false` means Hyper is still preparing its index and delivered nothing.

For all usage saved on this machine, `usageHistory()` reads the agents' own history files. `inHyper` marks the part Hyper ran:

```ts
const history = await reopened.usageHistory({ timeZone: 'UTC' })
for (const row of history.rows)
  console.log(row.day, row.model, row.tokens.input + row.tokens.output, row.inHyper)
```

Both show what was used, not how much of the plan is left. Costs are what the tokens would cost at API list prices, not what a subscription charges you.

## Handle errors

Calls throw a `HyperFailure`. Its `kind` means the same thing for every provider.

```ts
try {
  await reopened.send({ sessionId, prompt: 'Continue.' })
} catch (error) {
  if (!(error instanceof HyperFailure)) throw error
  switch (error.kind) {
    case 'signed-out':
      console.log(`Sign in to ${error.provider} again.`)
      break
    case 'limit-reached':
      console.log('Usage limit reached.', error.resetsAt)
      break
    default:
      console.log(error.kind, error.message, error.raw)
  }
}
```

`raw` is the agent's original error, unchanged, when there is one. An error Hyper doesn't recognize has the kind `other`.

Most problems happen after a message was accepted, while the agent works. Those don't throw. They arrive as entries:

- `turn.completed` with outcome `failed`. Its `failure` has the same fields as a `HyperFailure`.
- `error`, for a problem during a turn. `retrying` says whether the agent is trying again.
- `message.resolved` with outcome `failed` or `unknown`, for a queued message that didn't get through. `unknown` means Hyper can't tell whether it arrived.

When you're done and don't want the agents to keep running:

```ts
await reopened.close()
```

## Ship Hyper in your app

Hyper finds the files it needs next to its own code in `node_modules`. If your app is packaged differently, three things need care:

- **Node.js.** Hyper runs some of its parts as separate Node.js processes. Under Electron, Bun or Deno, pass `nodeBinary`, the path of a Node.js executable, to `createSessionManager`.
- **The Keeper.** If npm's `@on-mission/hyperdrive-keeper-<platform>-<arch>` package isn't there, pass the path of the program as `keeperBinary`. The Windows one isn't signed, so Windows 11 blocks it where Smart App Control is on. Sign the copy you ship.
- **Workers.** Claude and Cursor run in `worker-main.js` and `cursor-worker-main.js`. If you bundle Hyper, emit both as separate files, in the same folder as the chunk that holds Hyper.

### Files Hyper keeps

Each session has a folder in the data folder. `session.sqlite` holds its history and settings. `derived.sqlite` holds an index built from them. Long conversations also have `derived.saved.sqlite`, a copy of the index that Hyper starts from after the computer restarts. The first read of a session then waits up to 250 ms for the index, without holding up anything else, and goes on without it after that. If the copy is missing or damaged, Hyper builds the index again in the background, and reading a very long conversation is slower until it finishes.

- **Backing up or restoring:** leave `derived.sqlite` and `derived.saved.sqlite` out. If you put an older `session.sqlite` back, delete both of them beside it.
- **On Windows:** Hyper keeps a random ID in the registry key `HKCU\Software\HyperdriveBoot`, to tell whether the computer restarted. The key is held in memory only and is gone after a restart.

#### Data folder compatibility

Hyper saves values in V8's serialization format. The wire version comes from the JavaScript engine that wrote the value. Use a runtime with the same or a newer V8 version to read the data folder.

- Electron 45 writes V8 wire format 16. Released Node.js 24, 25, and 26 cannot read format 16 yet. Use Electron 45 or later to read a folder with those values. You can run Electron as Node.js by setting `ELECTRON_RUN_AS_NODE=1`.
- A folder written by Node.js 24 can be read by Node.js 24 or later, or by Electron with an equally recent or newer V8 engine.

Going back to an older runtime after an upgrade can leave values written since the upgrade unreadable. Hyper names the wire version in the error, for example `V8 wire format 16: …`.

## Next

- [API reference](api/README.md)
- [Writing a provider](writing-a-provider.md)
