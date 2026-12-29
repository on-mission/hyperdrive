# Hyper

Hyper runs local coding-agent harnesses through a common TypeScript API. It starts and controls agents, records their work, and lets a manager reconnect without stopping the agent.

Read the [public interface](https://github.com/on-mission/hyperdrive/blob/main/design/keeper/PUBLIC-INTERFACE.md) for session behavior and the [manifesto](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/MANIFESTO.md) for design principles.

## Compatibility

`releaseCompat` is exported from the package and available without a build at `@on-mission/hyperdrive/compat.json`. Its `keeper` number is the Keeper wire protocol version; raise it only when a new Hyper cannot speak with Keepers already running, not for additive Keeper changes.

## Run a session

Install with `npm install @on-mission/hyperdrive`. Use `import hyper from '@on-mission/hyperdrive'` or the named imports below.

Hyper finds its own runtime pieces, so the example passes none of them:

- **Keeper.** `keeperBinary` if you pass it. Otherwise the binary in `@on-mission/hyperdrive-keeper-<platform>-<arch>`, found from Hyper's own location. If that package is not installed, `createSessionManager` throws `not-installed` naming it. From a checkout, build it with `cargo build --release --manifest-path keeper/Cargo.toml` and pass the path. The Windows Keeper binary is unsigned, so Windows 11 Smart App Control blocks it where Smart App Control is on; apps that bundle the Keeper sign their own copy.
- **Node** for workers and relays. `nodeBinary` if you pass it. Otherwise this process's executable when it is Node. Under Electron, Bun or Deno, `createSessionManager` throws until you pass `nodeBinary`.
- **Workers.** `worker-main.js` (Claude) and `cursor-worker-main.js` sit next to the modules that start them, and are found there. If you bundle Hyper, emit both as separate entries in the same folder as the chunk that holds Hyper.

```ts
import { codex, createSessionManager } from '@on-mission/hyperdrive'

const manager = await createSessionManager({
  dataDirectory: './hyper-data',
  providers: [codex({ clientName: 'Example' })]
})

const catalogue = await manager.listCatalogue({ provider: 'codex' })
const model = catalogue.models.find(item => item.id === catalogue.defaultModelId) ?? catalogue.models[0]
if (!model) throw new Error('Codex returned no models.')

const session = await manager.startSession({
  provider: 'codex',
  folder: process.cwd(),
  model: model.id,
  prompt: 'Summarize the project.'
})

const unsubscribe = await manager.subscribe(
  { ...session, after: null },
  entry => console.log(entry)
)
```

Call `unsubscribe()` when you have finished reading events. Use `close()` to stop the agents and release the data folder, or `detach()` to release it while the agents keep running. Open the same folder to reconnect. Opening starts no work. To interrupt one turn, call `stop({ sessionId, commandId })`.

Use `read()` to replay a snapshot or `subscribe()` to replay and follow entries. Pass `raw: true` to include harness frames. Use `send()` for messages (by default a message is queued and starts when no turn is running; `queue: false` acts now: answer, steer or start; `metadata` carries your own data and `role` the message's role; any send releases a Stop hold; see `PUBLIC-INTERFACE.md` for the rules), `answerQuestion()` to answer a question by question id, and `answerApproval()` to send the consumer’s approval decision. `readConversation()`, `forkSession()`, `restoreTo()`, `summarize()` and `switchSession()` work on the same session history; `ask()` asks a side question without changing it.

An unreadable saved entry appears in order even without `raw: true`. It is a `raw` entry with an `issue` and its original value in `frame`. Undecodable bytes are represented as base64. Ordinary harness frames, including any issue discovered only by reading their raw storage, still require `raw: true`. An unreadable indexed receipt, approval, or question fails with a `HyperFailure` carrying its raw value. A malformed question written by an older build without an index is visible in the chronological feed; lookup by its question ID requires an index.

A served entry without a usable ID does not advance the reconnect cursor. The last addressable entry remains the cursor, so the diagnostic itself can be seen again after reconnecting. The final unterminated frame is flushed only for inbound data. A fork that cuts through a batch can place raw frames with source keys, which the folds write.

If a harness reports that a saved conversation is gone, Hyper keeps the session bound to it and returns the harness’s error, including on the first message. The consumer decides whether to start another conversation. `setHostTools()` changes tools in the same conversation or throws. Before the first conversation exists, it sets the tools for that conversation.

See the [module map](https://github.com/on-mission/hyperdrive/blob/main/README.md#hyper-modules) for the source layout.

## Host tools

A host tool must settle promptly when the `signal` passed to its handler aborts. Stop can wait for the turn while a host tool is still running; Hyper does not answer for the tool on Stop. If a call is still pending when its signal aborts during Stop, the manager reports the wait and reports again when the handler settles.

## Providers

| Provider | Id | Harness |
| --- | --- | --- |
| Codex | `codex` | `codex --no-daemon app-server --listen stdio://` |
| Claude Code | `claude` | Node.js worker running the Claude Agent SDK |
| Grok CLI | `grok-cli` | `grok agent … stdio` using ACP over stdio |
| Cursor | `cursor` | Node.js worker running the Cursor SDK |
| Antigravity | `antigravity` | `agy acp` over stdio |

Import the five factories from `@on-mission/hyperdrive`, or enumerate `builtInProviders` from `@on-mission/hyperdrive/providers`. To write your own provider, see [Building a provider](docs/building-a-provider.md); its types and helpers are in `@on-mission/hyperdrive/provider`. Each entry has an id, display name, company, capability declaration and `create(options)`. The provider subpaths also export the individual entries. See [provider support](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/docs/providers.md) for what works with each harness and what has been verified.

Pass `clientName` to name your application to the harness. The factory options support a data directory and, where the harness allows them, an executable and home override. The SDK providers use the data directory for their SDK installation.

- `setup({ provider })` returns the install offer and sign-in lanes. `install()` and `startSignIn()` begin explicit operations. Linux is offered the same install methods as macOS. A lane input marked `when: 'after-link'` is one the vendor asks for once the user has opened the link (a code from the sign-in page): hand it over with `submitSignIn({ provider, inputs })`, which writes it to the vendor as given, and the vendor decides whether it is right. An input with `choices` takes only one of those values; `startSignIn()` refuses any other.
- `status({ provider })` asks the harness for current account information each time. A session call reports its own harness error and a later call tries again. `unsupported-host` means the provider does not run on this machine; it lists this host and the hosts the provider does run on.
- `listCatalogue({ provider, refresh: true })` reads the model list and options. Without a refresh the provider may reuse its models until sign-in completes.
- `planLimits({ provider })` asks for current plan limits. `usageHistory()` reads usage the harness saved. In a conversation, the latest `usage` entry for a turn replaces the previous one.
- `listCommands({ sessionId })` returns the slash commands and skills the harness lists, each with the text that runs it in a message; `listCommands({ provider, folder })` does so before a session exists, where `support.commands.withoutSession` is true.

An application can supply any plain object that implements `Provider`. See [Building a provider](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/docs/building-a-provider.md).

## Served sessions

Use `serveSessionManager()` and `connectSessionManager()` to access the session manager from a second local process. The served sign-in call returns the link and the local manager also returns the completion promise. `detach()` is local to the process owning the manager.

The repository has a command-line tool, [`apps/hyper-cli`](https://github.com/on-mission/hyperdrive/tree/main/apps/hyper-cli), which is not published to npm. Its `hyper serve` command serves a manager this way, and its session and usage commands connect to it; provider commands such as `hyper status` and `hyper models` run on their own.

See [Keeper and session ownership](https://github.com/on-mission/hyperdrive/blob/main/packages/hyper/docs/keeper.md) for process and record details.
