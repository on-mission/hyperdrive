# Writing a provider

A provider teaches Hyper to drive one harness: a program that runs an AI agent. If your harness can be started as a process and spoken to over standard input and output, you can write a provider for it.

A provider is a plain object. You don't register it, extend a class or change Hyper. You pass it to `createSessionManager` next to the built-in ones, and it works the same way: the built-in providers use nothing that yours can't.

This page builds a complete provider for a tiny made-up harness. The [provider interface](api/hyperdrive/interfaces/Provider.md) in the API reference documents every field.

## How the pieces fit

```text
your app ── Hyper ── Keeper ── harness
              │
           provider
```

- **The Keeper** is a small process beside each agent. It holds the harness's input and output, and writes every byte in both directions to disk, in order. That is the *record*.
- **Your provider** does no input or output while the agent runs. It says which command to start, turns Hyper's commands into bytes, and turns the record into events.

One rule matters more than the rest: **your app can be replaced while the agent works, and then the record is all that is left.** The new process rebuilds your provider's state by reading the record again. So:

- `fold.apply` is pure. The same entries always give the same result: no clock, no randomness, no files, no network.
- `driver.encode` never changes state. It isn't called again on replay. If the fold needs to know something about a command, put it in the bytes, or return a `{ note }`, which is saved in the record and read back by the fold.

## The harness

Ours reads and writes one JSON object per line. Save it as `echo-agent.mjs`:

```js
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const say = message => console.log(JSON.stringify(message))

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  if (request.type === 'open')
    say({ type: 'opened', conversation: request.conversation ?? randomUUID() })
  if (request.type === 'prompt') {
    say({ type: 'started', prompt: request.id })
    say({ type: 'text', text: `You said: ${request.text}` })
    say({ type: 'finished' })
  }
}
```

## The provider

The samples from here on form one file, `echo-provider.ts`.

### Types and helpers

```ts
import { fileURLToPath } from 'node:url'
import {
  decodeJsonLines,
  sourceKey,
  stdio,
  type DecoderState,
  type FoldOutput,
  type JsonValue,
  type MessageAnchor,
  type Provider,
  type ProviderSupport,
  type SessionEventInput
} from '@on-mission/hyperdrive'

/** What the harness says. */
type Frame =
  | { type: 'opened'; conversation: string }
  | { type: 'started'; prompt: string }
  | { type: 'text'; text: string }
  | { type: 'finished' }

/** What the fold remembers while it reads the record. */
type State = {
  decoder: DecoderState
  ready: boolean
  resuming: boolean
  conversation: string | null
  turnId: string | null
}

/** What is saved when a turn ends, so older records can be dropped. */
type Body = { conversation: string | null }

const toLine = (message: JsonValue): Uint8Array =>
  Buffer.from(`${JSON.stringify(message)}\n`)
```

`decodeJsonLines` handles lines that arrive in pieces. `stdio` is the connection for standard input and output.

### What the provider supports

`support` tells your user what the harness can do. Every field is required, so nothing is left unsaid. Hyper doesn't check these claims.

```ts
const support: ProviderSupport = {
  messageKinds: ['user'],
  changeModel: false,
  handoff: { deliver: true, inlineContext: false },
  fork: { latest: false, throughTurn: false, ephemeral: false },
  hostTools: false,
  vendorTurns: false,
  work: false,
  turnDiff: false,
  continueTurn: false,
  limitReset: 'none',
  questions: false,
  approvalNotes: false,
  toolImages: false,
  toolUi: false,
  compaction: false,
  goals: false,
  commandsFromText: false,
  commands: false,
  vendorTools: { changeable: false, helpers: ['leave'], questions: ['leave'] }
}
```

### Reading the record

`fold.apply` receives one record entry at a time and returns *outputs*: events to show, bytes to send, and facts for Hyper, such as "this turn started".

```ts
const foldFrame = (
  state: State,
  frame: Frame,
  anchor: MessageAnchor,
  replayFrom: { seq: number; byteOffset: number }
): FoldOutput<Body>[] => {
  const event = (event: SessionEventInput): FoldOutput<Body> => ({
    type: 'event',
    key: sourceKey({ anchor, kind: event.type }),
    event
  })

  switch (frame.type) {
    case 'opened': {
      const out: FoldOutput<Body>[] = [
        {
          type: 'vendor-session',
          resume: { vendorSessionId: frame.conversation }
        }
      ]
      if (state.resuming)
        out.push({
          type: 'resume-status',
          status:
            frame.conversation === state.conversation ? 'confirmed' : 'unknown'
        })
      state.ready = true
      state.conversation = frame.conversation
      return out
    }
    case 'started':
      state.turnId = frame.prompt
      return [
        {
          type: 'turn-started',
          turnId: frame.prompt,
          commandId: frame.prompt
        },
        event({ type: 'turn.started', turnId: frame.prompt })
      ]
    case 'text':
      if (state.turnId === null) return []
      return [
        event({
          type: 'text.completed',
          turnId: state.turnId,
          itemId: `${state.turnId}-text`,
          text: frame.text
        })
      ]
    case 'finished': {
      const turnId = state.turnId
      if (turnId === null) return []
      state.turnId = null
      return [
        event({ type: 'turn.completed', turnId, outcome: 'completed' }),
        {
          type: 'turn-ended',
          turnId,
          settled: true,
          body: { conversation: state.conversation },
          replayFrom
        }
      ]
    }
  }
}
```

Three things to notice:

- **Keys come from the record.** `sourceKey` builds an event's identity from the position of the message that caused it, so replaying the record never shows it twice.
- **A turn has two sides.** `turn-started` and `turn-ended` tell Hyper what the agent is doing. The `turn.started` and `turn.completed` events are what your user sees. Send both.
- **After a resume, say how it went.** Hyper waits for `resume-status`. Without it the session hangs.

### Putting it together

```ts
export const echo = (): Provider<State, Body> => ({
  id: 'echo',
  displayName: 'Echo',
  company: 'Example',
  support,

  account: {
    methods: {},
    read: async () => ({
      kind: 'installed',
      signIn: {
        kind: 'signed-in',
        method: null,
        account: { plan: null, email: null }
      }
    }),
    checkForUpdate: async () => ({ kind: 'not-reported' }),
    signIn: null,
    limits: null
  },

  agent: {
    takeoverVersion: 1,

    launchSpec: ({ folder, nodeBinary }) => ({
      command: nodeBinary,
      args: [fileURLToPath(new URL('./echo-agent.mjs', import.meta.url))],
      env: { ...process.env },
      cwd: folder,
      channels: [{ type: 'stdio', id: 'stdio' }]
    }),

    driver: {
      encode(state, command, commandId) {
        if (command.type !== 'prompt')
          return {
            refused: {
              code: 'unsupported',
              message: `Echo has no "${command.type}".`
            }
          }
        if (!state.ready) return { wait: 'agent-ready' }
        return [
          {
            connection: stdio,
            bytes: toLine({ type: 'prompt', id: commandId, text: command.text })
          }
        ]
      }
    },

    fold: {
      initial(input) {
        const conversation =
          input.mode === 'resume'
            ? input.resume.vendorSessionId
            : input.mode === 'continue'
              ? input.body.conversation
              : null
        return {
          state: {
            decoder: { bytes: [], anchor: null },
            ready: input.mode === 'continue',
            resuming: input.mode === 'resume',
            conversation,
            turnId: null
          },
          out:
            input.mode === 'continue'
              ? []
              : [
                  {
                    type: 'send',
                    actionId: 'open',
                    connection: stdio,
                    bytes: toLine({ type: 'open', conversation })
                  }
                ]
        }
      },

      apply(state, entry, context) {
        const out: FoldOutput<Body>[] = []
        for (const line of decodeJsonLines(state.decoder, entry, context)) {
          out.push({
            type: 'raw',
            key: sourceKey({ anchor: line.anchor, kind: 'raw' }),
            frame: line.value as JsonValue
          })
          out.push(
            ...foldFrame(
              state,
              line.value as Frame,
              line.anchor,
              line.replayFrom
            )
          )
        }
        return { state, out }
      }
    },

    turnEnd: {
      bodyVersion: 1,
      migrate: ({ body }) => body as Body
    }
  }
})
```

What each part of `agent` does:

| Part | Its job |
| --- | --- |
| `launchSpec` | The exact command, arguments, folder and environment. `env` is the agent's whole environment, not an addition to yours. |
| `driver.encode` | Turns one command into bytes. Return `{ refused }` for a command your harness doesn't have, or `{ wait: 'agent-ready' }` while it is still starting. |
| `fold.initial` | The state at the start of a record, and the first bytes to send. `new` starts a conversation, `resume` reopens a saved one in a new process, and `continue` picks up a process that is already running, so it sends nothing. |
| `fold.apply` | Reads one record entry and returns outputs. |
| `turnEnd` | Reads the `body` saved at the end of a turn. Raise `bodyVersion` when its shape changes, and convert older bodies in `migrate`. |
| `takeoverVersion` | Raise it when a new version of your provider can't safely take over an agent that an older version started. |

## Try it

```ts
import { createSessionManager } from '@on-mission/hyperdrive'

const manager = await createSessionManager({
  dataDirectory: './echo-data',
  providers: [echo()]
})

const { sessionId } = await manager.startSession({
  provider: 'echo',
  folder: process.cwd(),
  model: 'echo-1',
  text: 'Hello'
})

const finished = Promise.withResolvers<void>()
await manager.subscribe({ sessionId, after: null }, entry => {
  if (entry.type === 'text.completed') console.log(entry.text)
  if (entry.type === 'turn.completed') finished.resolve()
})
await finished.promise
await manager.close()
```

Run it with `node echo-provider.ts`. It prints `You said: Hello`.

## Growing it

Add what your harness can do, one piece at a time. For each piece, set the `support` field, encode the command, and return the matching output.

| Your harness can… | Command to encode | Output to return |
| --- | --- | --- |
| stop a turn | `interrupt` | `turn.completed` with outcome `stopped`, then `turn-ended` |
| take a message during a turn | `steer` | `steer-result` and `steer-delivered` |
| ask for approval | `answer` | `request-opened` with `kind: 'approval'`, then `request-closed` |
| ask questions | `reply` | `request-opened` with `kind: 'question'`, then `request-closed` |
| use your user's own tools | `tool-result` | `request-opened` with `kind: 'tool-call'` |
| change model or settings | `set-model` | `settings-result` |
| refuse a message | | `prompt-rejected` |
| fail beyond recovery | | `problem` |

Optional parts of the provider object add more: `setup` (install steps), `models` (a model list), `commands` (slash commands and skills), `usageHistory`, and `close` (release what your provider holds). A sign-in goes in `account.signIn`, and plan limits in `account.limits`.

## Rules worth following

- **Pass everything on.** Send each message from the harness once as `raw`, unchanged, next to the events you make from it. Pass on what you don't recognise too.
- **Keep the harness's own errors.** Say what an error means with one of the shared failure kinds, such as `signed-out` or `limit-reached`, and attach the original as `raw`.
- **Never answer for the user.** Every approval and question reaches your user, with every choice the harness offered.
- **Don't add timeouts.** A slow agent is working. Wait for an answer, an exit or a stop.
- **Don't copy the harness's limits.** Pass the message on and let the harness refuse it.
- **Test replay first.** Record a session, then fold it whole and split at every entry. The events must be the same.

[Building a provider](../packages/hyper/docs/building-a-provider.md) has the full list, with the bugs behind it. It is written for the providers inside this repository, and the rules apply to yours as well.

## What Hyper does with a broken provider

Hyper doesn't validate providers. Opening a manager never inspects yours or refuses it.

- If a call needs something your provider doesn't have, that call throws.
- If your code throws, the call that needed it throws, with your error attached.
- Two providers with the same `id` throw when that `id` is used.
- Other providers and their sessions carry on.

Keep your provider's `id` stable. Each session saves it to find your provider again.
