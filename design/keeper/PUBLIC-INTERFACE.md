# Hyper’s public interface

The [Hyper manifesto](../../packages/hyper/MANIFESTO.md) describes the purpose of the library. This page describes what callers can expect.

## What Hyper is

Hyper is a library for controlling agent harnesses. It does this, and only this:
- starts agents, controls them, and manages their processes
- passes along whatever the consumer gives them
- passes every piece of their data to the consumer **word for word**, in one common structure

**It doesn't govern harnesses, secure them, or manage their tools.** Work on any of those is out of scope, however useful it sounds.

## The test for everything in Hyper

**Is this something a consumer would want to do with the library, is it reasonable, and is it absolutely required?** If not, it doesn't go in, and if it's already in, it comes out.

- No limits. We don't know yet where any belong. That includes a model's context size: pass everything on, and let the harness say it's too long.
- No timeouts, safety checks or labels unless normal use breaks without them.
- Between two designs that work, pick the one with fewer states and fewer ways to fail.
- Protection that can fail a working agent is a bug, not a feature.
- Anyone proposing a new option, limit, state or check says which consumer need fails without it. Reviewers ask for removals, not only additions.

## 1. Who this is for

Hyper is a library. Its promises are written for any consumer, never for one app. A question about Hyper is asked as "what does this call promise?", not "what will one app show?".

Hyper offers mechanisms and reports facts. The consumer decides policy.

## 2. Stopping and letting go

The manager offers three ways to stop or let go of agents.

| Call | Agents | Data folder |
|---|---|---|
| `stopEverything()` | all stopped | still held by this manager |
| `close()` | all stopped | let go |
| `detach()` | **keep running** | let go |

**Stopping an agent can wait on the agent.** Before Hyper stops a running agent, its provider may first ask the agent to end what it is running (Cursor does: its shell commands would otherwise outlive it). Hyper waits for the agent's answer or exit and sets no time limit of its own: an agent that is alive and never answers makes the stop wait. The consumer decides how long. `close()`, `stopEverything()`, `deleteSession()`, `restartAgent()` and `switchSession()` take an optional `signal` (`close({ signal })`, `stopEverything({ signal })`, and a `signal` field beside the others' existing fields). When it aborts, the wait ends for every agent the call is stopping; an already aborted signal skips the wait and the request is not sent. The call is not cancelled: the agent is stopped as usual and the call returns as it would have. Without a signal the wait lasts until the agent answers or exits, which can be forever. The Keeper stop always follows the wait, however the wait ends. A call that joins a `close()`, `stopEverything()` or `restartAgent()` already under way brings its signal to it, and any caller's abort ends the wait. Whatever the agent had not ended when the wait was cut short keeps running if it lives outside the agent's own process group.

On the served manager the same four calls (`close()` is local only) take the same `signal`. An abort does not travel as a message: it closes the request, and the daemon ends the wait when it sees the request close. The client's call then rejects with `cancelled` while the daemon carries the stop through, so the client does not receive the call's result. A client that disconnects for any other reason ends the wait the same way.

`stop({ sessionId, commandId? })` is separate: it interrupts one session's current turn. It resolves after that turn has ended and work already sent before Stop has been decided. A queued steer normally must be cancelled or start and end. If the harness may accept a message without reporting it again, Stop waits only for the interrupted turn. If the message starts later, it appears as an active turn that a new Stop ends. An unknown delivery is decided without sending it again. A `send()` with `queue: false` that has not become a turn yet is not left to run: if its message has not been written, it is not sent, and that `send()` rejects with `cancelled` ("The message was stopped before it was sent."); if it has been written, Stop waits for its turn to start and stops it. `stopped` means there was work to stop, including such a message, and `idle` means there was no turn left to interrupt. A message the harness rejects while Stop waits for its turn starts none, so Stop answers `idle` and the `send()` carries the rejection. If Hyper cannot determine the outcome of a previously submitted prompt or Stop, it reports the outcome as unknown. Stop has no time limit: if the harness never ends, `close()` ends the agent and settles the wait. `detach()` leaves the agent running and ends the wait with the released-folder error. A later retry with the same command ID does not interrupt a new turn.

Sending a message with `queue: false` during a running turn tries to steer that turn, including turns the agent started itself. If the steer is missed, the message can start a turn once the running turn ends. Its `message.user` then opens that turn and keeps `steer: true`, which says how it was sent. A message sent with the default `queue` does not steer: it waits for the running turn to end. Sending a message never interrupts the running turn. `message.resolved` with outcome `delivered` means Hyper has evidence that the message was handed over; it does not mean the agent used it.

| `send()` route | What is known |
| --- | --- |
| `queued` | The message is waiting to be written. |
| `handed-over` | The prompt was written, but the harness has not confirmed its turn started. |
| `started` | The harness has shown that the prompt's turn began. |
| `steered` | The message was accepted as a steer. |
| `answered` | The message answered an open question that takes a typed answer. |

`turn.confirmed` identifies the turn, command and harness frame that showed it began; `turn.started` retains its existing meaning.

`send()` takes `{ sessionId, prompt, images?, commandId?, metadata?, role?, queue? }`. The prompt reaches the harness exactly as given; Hyper adds no label, prefix or sender. One harness takes a turn as a single text: on Cursor, a new conversation's first message has the session's `appendSystemPrompt` in front of it, and a message that carries a pending handoff has the handoff in front of it, each followed by a blank line. Cursor's SDK has a system prompt option, but it fails with "Custom system prompt is not enabled for this account" unless Cursor turned it on for that account; a consumer whose account has it can pass it through `harnessOptions`.

- **Any send releases a Stop hold.** After `stop`, or after a reopen that parked waiting messages, the next `send()` releases the hold, whatever `queue` is. A queued send then starts a turn at once. Repeating a send that was already accepted (the same `commandId`) returns its first result and releases the hold the same way, so a consumer that is unsure whether its queued message got through can ask again.
- **`queue`** defaults to `true`. A queued message is recorded as `message.queued` and `send()` returns `queued`, even when the session is idle. If no turn is running, or the session was held by Stop, it starts a turn at once. If a turn is running, it waits for that turn to end and then starts a new turn; a queued message never steers. With `queue: false`, `send()` acts now: it answers the open question, steers the running turn, or starts a turn. If the agent needs to reattach or restart, Hyper saves the message and returns `queued`. After recovery Hyper checks the current question or turn before offering the message. Stop can hold it while it waits. If recovery fails, Hyper reports the failure on `message.resolved` with the original command ID.
- When queued messages are ready, Hyper submits the waiting messages in arrival order. Claude, Codex, Grok, and Antigravity send the messages as ordered content blocks in one turn-start request. Cursor and providers without a batch format send one message per turn. Each message keeps its own history and delivery outcome.
- **A command is never batched.** A provider states its harness's rule for a message that runs one of the harness's own commands or skills (`startsCommand(text)`; Claude and Grok: the text begins with `/`; Antigravity: a `/word` standing alone anywhere in the text, since agy runs a command written mid-text, and only from a request's first text block). Such a queued message is sent as a turn of its own, in queue order: the messages waiting before it go first, in their own turn, and the ones after it follow. Its text is not changed. A provider without the rule batches as above. `support.commandsFromText` says whether the harness runs commands from a message's text at all: true for Claude, Codex, Grok and Antigravity; false for Cursor, where `/name` reaches the model as words. Codex runs a skill from `$name` anywhere in the text (seen live on 0.177.4) and takes `/name` as words. It needs no `startsCommand` rule, so its messages batch as above.
- **Questions.** While a question is open, a message sent with `queue: false` answers it only when the ask holds one question that `allowsText`: the message is its text answer. Any other open ask refuses it with `invalid-request`; answer it with `answerQuestion()` (see *Questions are passed on, not judged*).
- **`metadata`** is a JSON object that Hyper records and returns as given, in `message.queued`, `message.user`, conversation items (`readConversation()`) and replay. A send or `answerQuestion()` that answers an open question puts its `metadata` on the answer: `question.answered` and the conversation's `decision` item. Hyper does not read or check it beyond its being a JSON object.
- **`role`** is the message's role: `user` (the default), `system` or `assistant`. Each provider declares the roles it takes in `support.messageRoles`; the built-in providers take `user`, and Codex also takes `system` (as a developer message for the next turn; it can't steer a running one). A role the provider does not take is refused with `unsupported-by-provider` and `capability: 'messageRoles'`, before anything is recorded or queued, also when a question is open. A role other than `user` is also refused with `invalid-request` while a question is open and the send would answer it (`queue: false`), since only a user message answers a question. `startSession()` takes the same `role` and `metadata` for its first message. `role` never changes how a message is routed.
- **`commandId`** is optional, also with `queue: true`. Pass your own to correlate the outcome; a queued message's `message.resolved` is keyed by its message id.
- **A message this Hyper did not send.** When the harness reports a user message that came from somewhere else, such as a message another client queued for the same conversation, Hyper records it as a `message.user` in the turn the harness started for it, with `sentBy: { kind: 'vendor', clientId? }`; `clientId` is the harness's id for the message, as given. It has no `messageId`, since no `send()` made it. The conversation's `message` item carries the same `sentBy`, and the message is that vendor turn's `you` in `readTurns()` and `readConversation()`. Codex reports these. Claude reports the prompt of a turn it starts by itself, such as a scheduled prompt, a wakeup it set, or a background task's notice, word for word and without a `clientId`. A message the harness doesn't report stays unseen.

`send()` and `startSession()` accept `images`, each `{ path, mediaType? }` or `{ data, mediaType }` with base64 data; the prompt may be empty. Hyper sends them in the harness's own form and passes on its errors. A path keeps image bytes out of the conversation history and caches. `support.images` says whether a provider takes images, `steer` whether it takes them during a running turn, and `roles`, when present, the only roles whose messages may carry them (Codex: `user`; a system message with images is refused before anything is recorded); if not, the message waits for the next turn. An image sent while a question is open is refused, since an answer is text. Keeper has a 64 MiB limit per encoded message.

### Images in tool results

A picture a tool gives (a read of an image file, an MCP tool's image, a generated image) is on that call's `tool.completed`, in `images`, beside `output`:

```ts
{ type: 'tool.completed', toolCallId, output: string, images?: ImageRef[], structured?: JsonValue, … }

type ImageRef = {     // at least one of path, url, data
  path?: string       // a file the harness names
  url?: string        // a link the harness gave
  data?: string       // base64 bytes, as the harness gave them
  mediaType?: string  // the harness's word; absent when it gives none
  prompt?: string     // a generated image's revised prompt
}
```

- **One image, one entry,** in the harness's order, with everything the harness gave for it. Where an image sat among the text is in `raw` only.
- **`data` is the harness's bytes:** never resized, re-encoded or cut.
- **A path stays a path.** When the harness names a file and sends no bytes, the entry is `{ path }`; Hyper does not read the file. When it sends both, the entry has both.
- **`output` is the result's text.** For an MCP tool it is the result's text blocks joined, on every provider; an image the harness sent as a block is never left in it as text.
- **`structured`** is an MCP result's `structuredContent`, as the harness passed it. Claude and Codex pass it; the Cursor SDK does not. Claude then gives the model, and `output`, that content as JSON text in place of the result's own text blocks.
- **`support.toolImages`** is `false` when a provider never puts an image on a tool result, or `{ hostTools }`: whether the harness passes an image a host tool returns to the model as an image. True on Claude, Codex, Cursor and Antigravity; false on Grok, whose harness gives its model the image as text. Whether a given model can see an image is not Hyper's fact. It is a fact for consumers, not a check.
- **Grok** reports an MCP tool's image as a `data:image/…;base64,` line inside the result's text. A line that is exactly one such URL is also an entry in `images`; `output` stays as Grok gave it.
- **Where only a path comes:** Codex's image view; generated images on Grok and Cursor. Codex's generated image has its path and its bytes. A read of an image file on Cursor or Antigravity carries no image. Antigravity's image blocks are read as its protocol defines them and have not been seen live.

### Pages tools declare

An MCP server can declare a page for one of its tools (an MCP App): the tool's `_meta.ui.resourceUri` names a `ui://` resource of type `text/html;profile=mcp-app`. A harness can also declare a page of its own. Either way, the call's `tool.completed` says so:

```ts
{ type: 'tool.completed', toolCallId, output, structured?: JsonValue, resultMeta?: JsonValue, page?: ToolPage, … }

type ToolPage =
  | {
      kind: 'resource'        // a page to read with readResource() and render (an MCP App)
      server: string          // the MCP server's name, as the harness names it
      tool: string            // the tool's name on that server
      uri: string             // the page's address, as declared
      display?: 'inline' | 'fullscreen'  // when the harness says which display the tool prefers
      declaration?: JsonValue // the tool's own `_meta`, unchanged, when the harness passes it
    }
  | {
      kind: 'link'            // a page that already lives at a web address
      url: string
      title?: string
    }
```

- **`page` is present only when something declared one:** the tool's MCP server, or the harness for a page tool of its own. Hyper never infers a page from a file name, a MIME type, a URL in the text or a tool's name. An HTML file the agent writes or a server it starts is reported as the file change or the command it is; a consumer that wants the agent to say "show this" gives it a host tool for that.
- **`resultMeta`** is an MCP result's `_meta`, as the harness passed it; `structured` its `structuredContent` (see *Images in tool results*). A page is handed both, with the tool's input and `output`.
- **`server` and `tool` are spelled out,** so a consumer never parses a harness's tool name to find them.
- **`link`:** Claude Code's own `claude-artifacts` server publishes a page to the person's account; its result's typed `url` and `title` are the page. Nothing else makes a `link`.

Two calls let a consumer show a `resource` page. Each is the harness's own call, passed through the session's running agent, so it reaches servers from the person's own setup too.

```ts
readResource({ sessionId, server, uri, signal? }): Promise<{
  contents: { uri: string; mediaType?: string; text?: string; blob?: string; meta?: JsonValue }[]
  raw: JsonValue              // the harness's answer, unchanged
}>

callTool({ sessionId, server, tool, arguments?, signal? }): Promise<{
  content: JsonValue[]        // the result's content blocks, as the harness gave them
  structured?: JsonValue
  isError?: boolean
  meta?: JsonValue
  raw: JsonValue
}>
```

- **Neither starts a turn, the model sees neither, and neither is recorded.** They are a page talking to its server, not something the agent did; a consumer that wants a record keeps its own.
- **The harness decides whether a page's call may run.** Claude is asked for its own permission checks, so a call that would need approval from the model needs it from a page too, and arrives as an ordinary approval with no turn. Hyper adds no rule of its own.
- **They need the session's agent to be running.** Hyper starts none for them: a session whose agent is not running refuses with `invalid-request`. A call the provider has no way to make throws `unsupported-by-provider` with `capability: 'toolUi'`. The harness's own refusal (an unknown server, an address it does not take) comes back as its error.
- **Hyper does not fetch, render, clean or keep a page.** The HTML is passed exactly as the server sent it, with the server's frame rules in `meta`. Showing it safely is the consumer's job. A consumer that wants an old conversation to still show its page saves the HTML it read; the server may be gone later.
- **Hyper does not tell MCP servers that the client shows pages.** The harness is the MCP client and says what it says: Grok tells them, Claude and Codex do not, and a server that hides its page from such clients hides it here too.
- **A page's "say this in the conversation"** is the consumer calling `send()`.
- **`support.toolUi`** is `false` when a provider never carries a page (Cursor, whose SDK passes MCP results as text and images only; Antigravity), or `{ readResource, callTool }`: true on Claude, Codex and Grok. Grok's `callTool` answers with text only: no `structured` or `meta`, and an embedded resource arrives as JSON text. Codex passes the page's address, not the tool's declaration, so `declaration` is absent there.
- A session saved before `page` existed kept Codex's page address in `resources`; store step 9 moves it to `page`.

Before detaching for an update, compare the manager’s `versionsInUse()` with the new release’s `takeoverCompatibility()` to check that it can read the store and take over the running agents.

Session stores at version 3 contain V8 values. The portable reader also
opens version 4, which can contain both portable JSON and older V8 values.
The first release with this reader still writes V8. Once a later release
writes version 4, a build that reads only version 3 refuses the store. A
rollback after those writes needs a build that can read version 4.

If an old replaced store is missing, Hyper reports it; when no trace of a command ID survives, it cannot distinguish a retry from a new command.

A legacy value still needs a runtime that understands its V8 wire version.
Electron 45.6.1 writes V8 wire version 16, which Node 24.14.1 cannot read.
An unreadable history value retains its original bytes and position in the
decode issue. If the saved binding itself cannot be decoded, opening that
session fails with an error naming the wire version. Portable values do
not depend on either runtime's V8 version.

### `detach()`

```ts
detach(): Promise<void>
```

- **It puts the agents in the background.** They keep running and doing whatever they were doing, including using their own tools. Everything they say is recorded.
- It takes no options and can't be refused. Hyper stops nothing and cuts nothing off.
- The detached manager releases the data folder. Open another manager to make session calls.
- **To take the agents back**, call `createSessionManager` on the same data folder, in this process or a new one, with any version of Hyper that can read it.
- A consumer can give agents its own functions as tools. Those run in the consumer's process, not in Hyper or the agent, and Hyper leaves them alone. If that process is replaced while one is running, its answer is gone, and the agent would wait for it forever. So on reattach Hyper replies to that one call with an error saying no answer came. Hyper never runs it again. What to do next is the agent's decision.
- Within one manager, a tool call already running finishes with its original handler even if the selected tools change. If a replacement manager has a different schema, a call recovered before dispatch is checked against that new schema because the new handler will run it; a mismatch is returned as an error.
- While nobody is attached, an agent that needs an answer or one of the consumer's tools has to wait, and its vendor may give up first.

`detach()` exists only on the local manager. It is not part of the served session API. When using `connectSessionManager()` with `serveSessionManager()`, use the same Hyper version for the client and daemon.

**There is no time limit.** An agent nobody is attached to runs until a consumer stops it, it exits, or the machine restarts. Opening the data folder finds every agent still running there, so it can always be taken back or stopped.

## 3. Opening never starts work

`createSessionManager()` returns after taking control of the running agents' Keepers. Each session can finish catching up in the background.

- `getSession()` and `listSessions()` include `catchingUp: true` on a session with startup catch-up pending. The field is absent otherwise. The existing `state` still describes the session from the record available so far.
- Reads and subscriptions work during catch-up. Subscriptions receive committed entries once and in order as replay makes them available.
- A send is saved in arrival order and returns `queued` while the session is catching up, including a send with `queue: false`. Use the answer methods to respond to a question or approval during catch-up. Delivery waits for Hyper to reconcile what the agent already received. New prompts join the startup queue in order until it drains. Once the session is ready, an act-now send can answer its open text question while queued prompts wait. The startup hold on older waiting messages is already in place when the manager opens, so a send or `releaseQueue()` can release it immediately.
- Stop holds waiting messages immediately, including prompts saved by the previous host, and stops the turn after catch-up if it is still running. Answers wait for catch-up before Hyper checks whether the question or approval is still open. Operations such as switch, fork, restart and tool changes also wait for the session.
- The optional `onCaughtUp: (event: { sessionId: string }) => void` fires once per completed startup catch-up, including failure or agent exit. The field has cleared by then. Read the session for its current state and any failure. This callback has no conversation entry.
- Closing or detaching cancels pending catch-up and ends calls waiting for it. Detaching leaves the Keeper's record available to the next manager.

When startup diagnostics are enabled through `report`, the `Startup phases` line is emitted after the startup replays settle. Its `wallMs` still measures when the manager opened. The `catch-up-histogram` fields count completed sessions in disjoint bands ending at 10 ms, 100 ms, 1 s, 3 s and 10 s, with a final band for 10 s and above. Each duration starts when Hyper acquires the Keeper lease and ends when replay is committed and the pump is ready. `maxMs` is the longest completed duration, or zero when there are none. `incomplete` counts attempts that never reached ready.

**Creating a manager, or reattaching to running agents, never makes an agent do work.** It starts no turn and launches no agent process. This holds after `close()`, after `detach()` and after a crash.

What does continue:
- An agent that was **already working** keeps working. Hyper catches up on what it missed.
- Hyper serves the work that agent is already doing: its tool calls, its open approvals, and protocol replies.
- An answer or an interrupt that Hyper had already accepted for that work is still delivered, once.

What waits:
- **Every message that had not reached the agent**, including one that was accepted but not yet written when the last manager went away.
- A handoff waiting to be delivered to a new provider.
- An answer that could only be delivered by starting a new turn. Codex can ask a question and end its turn.

The same hold applies while Hyper is open when a turn ends `failed` with `failure.kind: 'limit-reached'`: the messages waiting then are not sent into the same limit (see *A turn that ended at a usage limit*).

Waiting messages stay on hold, in order, until the consumer does one of four things:
- calls `releaseQueue({ sessionId, commandId? })`
- sends a new message to that session
- repeats a send that was already accepted, with the same `commandId`
- calls `continueTurn()` and the harness takes it (see *Continuing a cut-off turn*); the waiting messages then follow the continued turn

The host loads saved session metadata when it opens the data folder and updates its in-memory list as session state changes. `listSessions` reads this list without reading history. Its work scales with the sessions and metadata it returns. Right after a commit changes a session's waiting messages, and until a background refresh catches up, a list opens that one session's store and reads its waiting messages up to the first one that can be delivered.

For a readable session, `getSession` and `listSessions` report `queueHold` as `stopped` when Stop or a missing conversation holds waiting messages, or `opened` when opening, another delivery failure or a usage limit holds them. A `stopped` hold takes precedence, and `queueHold` is `null` when no waiting messages are held.

The hold stays even if the agent was busy at reattach and finishes its turn later. **A turn finishing does not release the hold.** A hold that was released before the last manager went away is applied again on open.

Nothing accepted is lost, and nothing is delivered twice. A message the agent already received is never sent again.

An agent may start a turn on its own, for example when its background task finishes. That is the agent's work, and Hyper only records it.

### You can always continue a conversation

Stopping the process leaves its saved conversation available when the harness supports resume.

- Any call that needs the agent starts it again if it isn't running, on the same conversation. The consumer doesn't have to do anything first. Opening Hyper still starts nothing.
- A turn the agent was in the middle of when it stopped is ended, with `cutOffAt`. The conversation stays usable.
- Messages that were waiting are still waiting, and go out once, in order, when they're released.
- If starting or resuming the agent fails, the call reports the harness’s error. A later call attempts the requested operation again.

### If the agent is still running, its state is still open

| On reattach | The same agent is still running | The agent stopped |
|---|---|---|
| Open approval | can still be answered | closed as `disconnected` |
| Answer sent, result not known | settled from the record, or stays pending | closed as `unknown` |
| Waiting message handed over, no answer yet | settled when the agent answers | waiting again if the harness confirms every message it takes; otherwise `unknown` |
| Turn in progress | still in progress | ended, with `cutOffAt` |
| `leftAtOpen()` | session not listed | lists when the turn was cut off |

## 4. Providers

### A provider is anything that fits the interface

```ts
createSessionManager({
  dataDirectory,
  providers: [codex(), claude(), myOwnHarness()]
})
```

A provider is a plain object that meets one public interface. It can be a module, a plugin or an inline object, for a harness Hyper has never heard of. **Built-in providers get nothing an outside provider can't have.**

- Pass the provider object directly to the manager.
- Keep harness-specific behavior with its provider. The built-in roster names the providers available to consumers.
- Everything needed to write one is exported from `@on-mission/hyperdrive/provider`, and can be written without type casts.
- One object covers everything a provider does. Authors never see an internal split between running agents and account services.

```ts
type Provider = {
  id: string
  displayName: string
  company: string
  /** What this provider says it can do. Information for the consumer. */
  support: ProviderSupport

  /** Runs agents: launch, fold, driver and turn-end codec.  */
  agent: ProviderAgent

  /** The harness's own rule: this text, sent alone, runs one of its commands. Absent: no rule. */
  startsCommand?(text: string): boolean

  account: ...       // required account evidence and explicitly nullable operations
  // The remaining services are optional. Calling a missing one throws.
  setup?: ...        // install, cancelInstall
  models?: ...       // listCatalogue, model names
  commands?: ...     // the harness's commands and skills, for a folder
  usageHistory?: ...
}
```

### Approvals are passed on, not judged

When a harness asks for approval, Hyper passes the question to the consumer and passes the answer back.

- **Every request is shown,** including one Hyper has no special form for. Hyper never answers or declines for the user.
- **Every choice the harness offers can be picked,** including ones that save a rule, add a folder or change the permission level. It goes back exactly as the harness gave it.
- A plan waiting for approval is passed on the same way. So is a request to use one of the consumer's own tools: if the consumer wants those approved automatically, it answers them itself.
- Every `approval.requested` event carries `request`, the harness's original request, unchanged, next to the readable summary.
- **A decline can carry a note to the model**, such as "don't delete it, rename it". `answerApproval({ sessionId, approvalId, choiceId, note?, commandId? })` puts `note` into the harness's own field for it, exactly as given; Hyper adds no label or sentence around it. A choice that can carry one says so with `takesNote: true`. A note with any other choice, an empty note, or a note beside `response` is refused with `invalid-request` before anything is sent. The note is recorded on the `approval.resolved` event (`outcome: 'declined'`) and in the conversation's `decision` item.
- The note reaches the model the way the harness delivers it, on Claude and Cursor as the refused tool's result. A model may read a bare note as tool output and not as the person's instruction: Claude Haiku did, on macOS and on Windows. Hyper sends the note as given, so any framing ("The user declined this and said: …") is the consumer's to write into the note.
- **`support.approvalNotes`** says whether a provider's harness has such a field. Claude does (the denial's `message`) and so does Cursor (the rejection's `reason`); both give it to the model as the refused tool's result. Grok takes one with its one-time reject (`_meta.followup_message` on the permission reply, undocumented, seen in Grok 1.0.116): the model gets the note, the tool result only says to see the user's message, and the turn goes on, where a reject without a note ends the turn. Codex and Antigravity have none on their approval answers, so their choices never take a note, and Hyper never sends a message of its own in its place: a consumer that wants to say more sends a message. It is a fact for consumers, not a check: the choice's `takesNote` is the truth for one request.
- Offline tests cover Cursor's approvals. Their delivery from the live SDK is unverified, so what this section says about them, notes included, follows the SDK and those tests. A Cursor tool approval offers two choices, `approve` and `reject`. For an MCP tool, Cursor puts its own prefix in front of the reason ("User rejected MCP: <server>-<tool> - <note>"), where a shell rejection passes the note alone.
- **An approve can carry content**: the values of a form the harness asks to have filled in. The choice says so with `contentSchema`, the form's JSON Schema as the harness gave it. `answerApproval({ sessionId, approvalId, choiceId, content?, commandId? })` puts `content` into the harness's own field for it, as given. Hyper doesn't check it against the schema. Without `content` the choice goes back bare, also when the form has required fields. Content with any other choice, or beside `response`, is refused with `invalid-request` before anything is sent. So is content sent through `connectSessionManager()` to a server on an older Hyper that doesn't know the field. The content is recorded on the `approval.resolved` event (`outcome: 'approved'`) and in the conversation's `decision` item.
- **Codex also presents MCP elicitation as an approval.** For a form with fields, the accept choice carries Codex's `requestedSchema` as `contentSchema`. Hyper puts the answer's `content` into Codex's reply. Accepting a link or an empty form takes no content. Decline and cancel send the corresponding MCP action and leave the turn running.
- **An MCP server's request for input reaches Hyper as an approval on Claude**, with the three answers the protocol has as its choices: `accept`, `decline` and `cancel`. `accept` has a `contentSchema` when the form has fields, the same schema as `request.request.requestedSchema` on the approval; a link to open, or a form without fields, takes none. Neither `decline` nor `cancel` ends the turn. Claude (2.1.358) doesn't check the content either: missing fields and wrong types reach the server. It takes strings, numbers, booleans and lists of strings; for a nested object the server gets an error instead of the answer, and Claude reports nothing to Hyper.
- **An approval the harness doesn't wait on** carries `blocking: false`. It belongs to the session (no `turnId`), the session doesn't read `waiting` for it, queued messages don't wait for it, and a turn starting or ending doesn't close it; it closes when answered or when the agent ends. `getSession()` lists it in `openNonBlockingApprovalIds`, not in `openApprovalIds`. Every other approval leaves `blocking` out and keeps the meaning above.
- **Grok asks whether to trust a folder** it holds back, as `approval.requested` with `blocking: false` and `subject: { kind: 'folder-trust', folder, gates }`, where `gates` are Grok's own names for what it holds back, as given, with Grok's request attached. It arrives while the session opens, before any turn, so a first message sent with `startSession()` runs untrusted whatever the answer; a consumer that wants the answer first starts with an empty message. Its two choices are the answers Grok's protocol takes: `trust` (`scope: 'saved'`: Grok writes it to the person's own trust store, for every later Grok session in that folder's repository, the person's terminal included) and `decline` (`once`: it holds until that Grok process ends, and the next process asks again). Hyper never answers it. A yes takes effect in the next Grok process: in the running session Grok reloads the project's servers, but its project commands were not listed.

### Questions are passed on, not judged

A harness can ask the person several questions in one go. Hyper shows them as one `question` event and takes one answer for all of them.

```ts
type QuestionAsked = {
  type: 'question'
  questionId: string            // the ask: what answerQuestion() names
  turnId?: string
  questions: AskedQuestion[]    // 1 or more, in the harness's order
  request: JsonValue            // the harness's original request, unchanged
}

type AskedQuestion = {
  id: string                    // the harness's id, or the position ("1", "2", …) when it has none
  text: string
  header?: string               // a short label, when the harness gives one
  options: QuestionOption[]     // empty: answer with text only
  multiSelect: boolean          // more than one option may be picked
  allowsText: boolean           // a typed answer is accepted
  secret?: true                 // the harness asks for the answer to be hidden
}

type QuestionOption = { label: string; description?: string; preview?: string }
```

- **One ask, one event, one answer,** the way the harness asked. A field is absent when the harness didn't give it; Hyper never invents headings or descriptions. Question ids are stable for the ask, so a consumer answers by id even when the harness keys its answers by text.
- **`answerQuestion({ sessionId, questionId, answers, metadata?, commandId? })`** answers the ask. `answers` is keyed by question id, each `{ options?, text? }` with at least one of them; a question left out is unanswered (every built-in harness takes a partial answer). `options` are labels from that question's options, more than one only when it is `multiSelect`; `text` is allowed only when it `allowsText` and is not empty. Anything else, an empty `answers`, or an id the ask doesn't have, is refused with `invalid-request`. The only provider refusal is a provider whose `support.questions` is `false`: `unsupported-by-provider` with `capability: 'questions'`. `multiSelect` and `allowsText` are true only where the provider can carry them to the harness, so an answer that fits the ask is never refused later and Hyper never sends something else instead. It resolves with `{ outcome: 'answered' }` once the answer reaches the harness. A repeat with the same `commandId` and input returns the first result and never sends twice.
- **`declineQuestion({ sessionId, questionId, metadata?, commandId? })`** says no answer is coming. The provider sends the harness's own refusal: Claude's question tool is denied, Codex gets a response with no answers, Grok gets its cancelled outcome. A harness answered by a message gets nothing; the ask is closed in Hyper. It records `question.answered` with `outcome: 'declined'`, `answers: {}` and `text: ''`, and resolves with `{ outcome: 'declined' }` once the ask has closed, so a message sent next is delivered as a message. An ask takes one response: while an answer or a decline is being sent, and after one was delivered, the other is refused with `invalid-request`. It is recorded and repeated by `commandId` like `answerQuestion()`.
- **The provider sends the harness's own answer,** exactly in the harness's shape: Claude's answers keyed by question text, Codex's by id, Grok's as arrays, and one prompt listing each question with its answer for harnesses that are answered by a message.
- **`question.answered`** carries the same `answers`, keyed by question id, and `text`, the answers as one readable text derived by Hyper. The conversation's `decision` item carries both as `submitted`.
- **`support.questions`** is `false` when the harness never asks, or `{ multiple, multiSelect, descriptions, text }`: whether one ask can hold several questions, a question can take several options, options can carry descriptions, and a question can take a typed answer. These are facts for consumers, not checks: the event itself is the truth.

### A turn's diff is the harness's own

Some harnesses send one diff of everything a turn changed. Hyper passes it on as `turn.diff { turnId, diff }`.

- **`diff` is the harness's text, unchanged,** in git's unified diff format: one `diff --git a/<path> b/<path>` section per file. Hyper does not parse it, shorten it or rewrite its paths.
- **Each `turn.diff` holds the whole turn so far.** A later one for the same `turnId` replaces the earlier one and is never added to it. The last one is the turn's diff. It is an ordinary saved event: `read()` and `subscribe()` deliver it in order with the rest of the turn.
- **It is what the harness reported, not proof of what changed on disk.** A turn with no `turn.diff` may still have changed files.
- **`support.turnDiff`** says whether a provider's harness sends one. Hyper never builds a turn diff itself, from edits or from the folder. Where it is `false`, no `turn.diff` is written; each edit's own diff is on `tool.completed.changes` on every provider.
- **Codex** (`true`) sends it after each edit made by its patch tool, and once more as the turn ends. Seen live on 0.177.4:
  - Paths are relative to the root of the git repository holding the working folder, and to the working folder when it is in no repository.
  - A file's section runs from the file as it was when the patch tool first touched it in the turn, to the file as the patch tool last left it. A change a shell command made is never shown as a change: made before the patch tool's first edit of that file it appears as unchanged lines, made after the last it is absent, and a file only shell commands changed has no section.
  - A turn in which the patch tool changed nothing sends none, and Codex cannot be asked for a turn's diff afterwards.
- A session saved before this event existed keeps Codex's diffs as raw frames: `read({ raw: true })` entries with `label: 'turn/diff/updated'`, the text in `frame.params.diff`, the turn in `frame.params.turnId`.

### Commands and skills are listed, not managed

A harness has slash commands and skills the person runs by name. `listCommands()` returns what the harness itself lists, so a consumer can show a picker.

```ts
listCommands({ sessionId, signal? }): Promise<CommandList>
listCommands({ provider, folder, signal? }): Promise<CommandList>

type CommandList = {
  commands: CommandEntry[]      // one per harness row, in the harness's order, none left out
  raw: JsonValue                // the harness's original answer or frame, unchanged
}

type CommandEntry = {
  name: string                  // as the harness lists it, no leading slash
  description?: string
  argumentHint?: string         // what to type after it, when the harness says
  source?: 'built-in' | 'user' | 'project' | 'plugin' | 'admin'
  plugin?: string               // the plugin's name or id, when the harness names it
  path?: string                 // the file that defines it, when the harness gives one
  disabled?: true               // listed, but the harness will not run it
  invoke?: string               // the text that runs it in an ordinary message: "/review", "$review"
}
```

- **One list.** The harnesses list commands and skills together and run them the same way, so there is no kind. A field is absent when the harness didn't give it. `source` is the one field a provider translates (Codex's `repo` and Grok's `local` are both `project`); a word the provider doesn't know leaves it absent, and the harness's own word is in `raw`.
- **Running one is sending a message.** `send()` a message whose text is `invoke`, then any arguments. Claude Code and Grok run `/name` only at the start of a message; Codex runs `$name` anywhere in it. An entry without `invoke` can't be run from message text: a Codex skill whose name is listed twice, or a disabled one.
- **It asks the harness each time.** Hyper keeps no copy and sends no event when the list changes: read it when it's needed.
- **With `sessionId`** it is the harness's list for that session.
  - **Grok:** the session's agent is asked. **Antigravity** can't be asked: the call answers with the last list the session's agent announced. For both, the agent is started if it isn't running, as every call that needs the agent does. No turn starts. If a running Antigravity agent's announcement isn't known (it was made before this Hyper took the agent over), the call refuses at once with `refusal: 'restart-required'`: it never waits for one that isn't coming.
  - **Claude Code:** a running agent is asked, so the list has what that session alone knows (plugins and MCP servers it was given, a skill it found since it started). When the agent isn't running the call does not start it: Claude Code is asked in a short-lived process started with the session's own harness options, setting sources and MCP servers. That answer can lack a skill the session found while it ran. The same happens if the agent exits as it is asked. An agent started by a Hyper from before this call existed refuses with `refusal: 'restart-required'`; Hyper never returns a different list in its place.
  - **Codex** lists by folder: it is asked for the session's folder in a short-lived process, and the session's agent is neither needed nor started.
  - Asking a running agent is a read: nothing is saved with the session.
- **With `provider` and `folder`** it is a folder's list with no session, for a picker before a conversation's first message. It is offered only where the harness can be asked without creating a conversation in its own session list: Claude Code, Codex and Grok. Hyper opens no hidden session to get a list. Claude Code's process reads the person's user settings and the folder's project and local settings, with hooks off; for a stopped session it reads the session's `settingSources` instead when the session set them. Grok's answer without a session leaves out the commands of its own that need one (`hooks-*`, `plugins`, `reload-plugins`, `feedback`, `loop`); Hyper does not add them.
- **The harness decides what a folder shows.** Grok leaves a project's skills and commands out of a folder the person hasn't trusted.
- **Nothing is filtered.** The list includes entries that act on the conversation itself, such as Claude Code's `/clear`. What to offer is the consumer's choice.
- **`support.commands`** is `false` when the harness lists nothing (Cursor), or `{ withoutSession }` (false for Antigravity). A provider that lists nothing throws `unsupported-by-provider` with `capability: 'commands'`; the folder form on a provider whose `withoutSession` is false throws it with `capability: 'commands.withoutSession'`. A harness with an empty list returns `commands: []`.

### Hyper does not validate providers

- **Opening a manager never judges a provider.** It doesn't inspect one, start one, or refuse to open because of one.
- **A call that can't be done throws.** If a call needs a provider that is missing, broken, or lacks that capability, *that call* throws a clear error that names the provider and what went wrong.
- **One bad provider affects only its own sessions.** Other providers, and other sessions, carry on.
- `support` is never used as a promise to verify. If a provider claims something it can't do, the call that needs it throws.

| Situation | What happens |
|---|---|
| A call names a provider that wasn't given | throws `invalid-request`, naming the provider |
| The provider has no code for this call | throws `provider-unavailable`, naming the provider, or `unsupported-by-provider` with a `capability` when `support` declares it |
| The provider's code throws, or returns something unusable | that call throws, with the provider's own error as the cause |
| Two providers were given the same id | throws `invalid-request` when that id is used, not on open |
| A stored session's provider wasn't given | the session is still listed, its history can be read, and it can be deleted. Calls that need the provider throw. If its agent is running, it is left running. |
| A provider breaks while catching up on a running agent | that session is reported as failed and can be retried. Its agent is left running. |

### Account queries

`status({ provider })` asks the harness for its current account status and returns the answer. Hyper stores no account status, polls no provider, and uses no remembered status to decide whether to run a command. Installation and sign-in remain explicit operations.

A served client older than the host does not recognize `needs-update` and rejects that status.

| Answer | Meaning | What is possible next |
| --- | --- | --- |
| `not-installed` | Hyper cannot find the provider or its required Hyper component, such as Claude's SDK. | `setup()` describes installation; `install()` is available if offered, and `status()` can be called again. |
| `not-signed-in`, `signed-out` | The provider reports no signed-in account. | `setup()` describes sign-in, and `startSignIn()` is available if offered. |
| `not-signed-in`, `unsupported-sign-in` | The provider names a sign-in method Hyper does not support; `method` is its name. | `setup()` describes supported sign-in methods. |
| `needs-update` | The provider is signed in and works, but its version lacks a feature Hyper uses. Its nonempty `issues` list identifies the component, feature, required version and current version. | The consumer decides whether to update or continue. |
| `ready` | The provider reports a signed-in account; its method may be unknown. This does not mean quota remains. | Work can start; `planLimits()` reports available limit information. |

`checkForUpdate({ provider })` explicitly checks for updates and installs nothing. It returns `current`, `latest` and `available`, or null when the provider cannot say. For Cursor, `latest` is the SDK Hyper can install, not necessarily Cursor's newest release. A failed check throws with the original error; it never means signed out. `current: null` means the installed version is unknown.

If a harness cannot run a command, that call or turn reports the harness's error. The next call tries again. `planLimits()` asks for current limits, and conversation events carry any limits the harness reports during a session. A limits entry can report a provider stop with a status and no percentage; consumers that read only percentages will miss it. Model lists may be reused until a caller requests a refresh or sign-in completes.

| Answer or error | Meaning | What is possible next |
| --- | --- | --- |
| `planLimits()` returns null | The provider has no plan limits to report. | Nothing is available to read for this provider or account. |
| `planLimits()` returns limits | A report was understood. | `windows` lists what Hyper understood; an empty list does not prove there are none, and `raw` carries the provider's full answer where available. |
| `planLimits()` throws | The provider is signed out or not installed, or the read failed or could not be understood. | Setup and sign-in information remain available, and the read can be retried. |
| `refusal: stale-handoff` | The conversation moved on after the handoff was built. | `handoff()` builds a new one. |
| `refusal: restart-required` | The running agent can't do this until it is restarted. | `restartAgent()` starts it again in the same conversation; then repeat the call. |
| `refusal: command-id-conflict` | That command id was already used with different input. | A different request can use a new command id. |
| `delivery: unknown` | Hyper can't say whether the message arrived. | Repeating with the same command id never delivers it twice. |
| `hyper-unavailable` on `send()` | The manager let go before the outcome was known. | Reopening and repeating with the same command id delivers it once or reports that its arrival is unknown. |
| `version-too-old` | The harness reports its version is too old. | `checkForUpdate()` reports whether a newer version exists. |

A consumer can recover a send after an update by passing its own `commandId`.

### Providers explain their harness's errors

The harness knows its own limits and rules, so Hyper doesn't keep a copy of them. It passes everything on, and **each provider reads its harness's errors and says what they mean** in Hyper's common terms, such as signed out, limit reached, model unavailable or context too long.

The catalogue lists models and settings to choose from. Hyper passes unlisted model IDs and setting values to the harness; if a provider has no field for a requested setting, Hyper refuses it by name.

- **Models are in the order the harness lists them,** for every built-in provider. Where several of the harness's rows are one model (an alias and its full ID, or a model's fast version), the model takes the place of the first. If Claude lists one model twice, its first row gives the name, description and options.
- **`defaultModelId` is the harness's own default.** It is absent when the harness names none, or names one it doesn't list. Hyper never fills it in: the consumer picks a model. `summarize({ summarizer: { provider } })` for another provider then needs a `model` too.
- **Where an Antigravity model starts without an `effort`.** agy lists each effort as a model of its own and names one current model. The model holding it is marked `vendorDefault`, and its effort is agy's. For every other model agy names no default: Hyper starts at the first variant agy lists, and the option's `default` says which. To run at a particular level, pass `effort`.

- The harness's original error is always attached, complete and unchanged.
- An error the provider doesn't recognize is passed on as `other`, with the original.
- Hyper never refuses something because it predicts that the harness would.
- **The permission level can be changed at any time,** with or without changing the model. `changeSelection` passes the new level to the harness. If the harness can't do it, its error comes back, and the agent stays on the level it had.
- Every choice a harness offers is passed on, including Claude's `auto` permission level and plan mode.

### A turn that ended at a usage limit

Every harness ends the turn when the person's plan runs out, and the conversation stays usable. The failure carries the facts, and nothing else changes: Hyper keeps no timer and no picture of provider status, and never continues by itself. Continuing is the consumer's act.

- **`failure.kind: 'limit-reached'`** on the failed `turn.completed`, on `error` events and on thrown failures, with the harness's words in `message` and the original in `raw`.
- **`resetsAt`** (epoch ms) is when the harness says this limit resets, and null when it did not say. A time is taken only from what the harness said about this refusal, never worked out from percentages.
- **`limit`** is the harness's own name for the limit that refused the turn: the same string as that window's `name` in `limits` events and `planLimits()`, so a consumer looks up the window there. Absent when the harness named none.
- **`model`** is set when the limit is that model's alone.
- **`support.limitReset`** says where `resetsAt` comes from: `exact` (the harness gives the instant), `derived` (read from the harness's own words: a clock time or a duration), or `none` (in the forms seen, the harness never says; `planLimits()` may know). With `none`, a time the harness does give is still passed on. It is a fact for consumers, not a check.

| Provider | `limitReset` | `resetsAt` | `limit` |
|---|---|---|---|
| Claude | `exact` | the reset of the blocking window; with several, the latest, since the turn can go on only when all have reset; null if one has no reset. A window paid past by overage in use is no block. | that window's `rateLimitType` |
| Codex | `derived` | from Codex's sentence "Try again at 3:37 PM." or "…try again at Nov 11th, 2026 3:37 PM.", in the machine's local time, to the start of the next minute (Codex drops the seconds). When the message holds more than one, the last. No such sentence: null. | absent: Codex names no window for the limit (its `rateLimitReachedType` is a stop word, kept in `raw` and in `limits`) |
| Cursor | `none` | null: the sentence gives a date with no time; a `RateLimitError` that carries a numeric reset is passed on | absent; `model` for a per-model limit |
| Grok | `none` | null: the error carries no time | absent |
| Antigravity | `derived` | arrival time plus the duration in its quota line | absent |

**Waiting messages are held.** When a turn ends `limit-reached`, the session's waiting messages are put on hold (`queueHold: 'opened'`), so they are not spent on a turn the same limit would refuse. The usual ways release the hold: `releaseQueue()`, a new `send()`, or repeating an accepted send. So at the reset a consumer calls `releaseQueue()` when messages are waiting, and `send()` otherwise.

**Claude can wait inside the turn.** Started with `CLAUDE_CODE_RETRY_WATCHDOG=1` in the environment of the process that runs Hyper, Claude Code waits for the reset and carries on in the same turn. Hyper sets no switch for it. While it waits, its retry notices arrive as `error` events with `retrying: true` and the same failure: `limit-reached`, `resetsAt` and `limit`. The turn stays open, and Stop ends it like any turn.

`readConversation().items` contains messages, answers, questions, approvals, decisions and compactions; a summary stands where the turns it replaced stood, and `read()` still provides the original entries. A decision whose request is missing has `of: null`; in `readTurns()` its `request` is also null.
`readTurns()` excludes helper summaries, which remain available through `read()`. `readTurns()` yields turns, summaries and items without a visible turn; `above` excludes the named message’s turn, `below` includes it, and `after` yields newer items with partial turns marked `continued`. `above` and `below` are read from the turn index, as `fromTurn` and `toTurn` are. `original: true` shows turns replaced by a summary. `fromTurn` and `toTurn` limit it to the parts from one turn through another, as in `readConversation()`: with `original: true` they name turns a summary replaced, otherwise a summary is named by its first turn; neither goes with `above`, `below` or `after`. `after` takes an id returned by `readTurns` or `readConversation`. Pass the `throughEntryId` of the last part of a finished read to `after` to get everything saved since. If you stop a read early while turns overlap, items of turns not yet yielded may be skipped; read to the end, or read again without `after`. Abort its signal or stop iterating to end a read; `readConversation().items` and `read()` retain exact order across turns.
To join parts to entries: a turn part's `id` (`T1`, `T2`, ...) is a display id that no entry carries as its `turnId`; its `vendorTurnId` is the `turnId` its saved entries carry (null when the vendor gave none), and every message, answer and item `id` is its entry's `id`.
Reading a turn range returns the items belonging to those turns; each item belongs to exactly one turn's range.

**`compact()` asks the harness to compact its own context.** `compact({ sessionId, instructions?, commandId? })` uses the harness's own trigger: the same conversation, the harness's own summary. `summarize()` is different: Hyper writes the summary with a summarizer agent and continues on a new conversation, the same way on every provider. It takes `above` (the turns before a turn or message) or `below` (that turn and the ones after it).

- **It is a turn with no message.** The log shows `turn.started`, `compaction.started`, `compaction.finished`, `turn.completed` under one turn. No `message.queued` or `message.user` is recorded, also where the harness's trigger is a typed command. The one exception is `whileTurnRuns: 'joins'` during a running turn (below): the compaction then has no turn of its own.
- **It resolves when the compaction and its turn have ended** (with `joins` during a turn: when the compaction ends), with `{ outcome, attemptId, turnId, message }`: the outcome and the harness's words on a failure, as `compaction.finished` has them. `attemptId` is null when the turn ended and the harness started no compaction; the outcome is then `failed`. There is no time limit. If the agent ends first the outcome is `interrupted`. A `commandId` compacts at most once. A request already handed to the harness is never sent again: a repeat with the same `commandId` returns its result, whether it compacted, ended without compacting, or is still running (the repeat then waits for it). A refusal depends on who refused. When the provider refuses before sending (Codex while a turn runs, Grok while its previous request is unanswered), nothing was sent, so a repeat is a new attempt: refused again while the turn runs, or compacting once it has ended. When the harness itself refuses (Cursor), the refusal is recorded, and a repeat returns it. The same `commandId` with different instructions is refused with `invalid-request` and `refusal: 'command-id-conflict'`.
- **`support.compaction`** is `false`, or `{ instructions, whileTurnRuns }`. A provider with `false` refuses the call with `unsupported-by-provider` and `capability: 'compaction'`. `instructions` given where `instructions` is `false` are refused the same way and nothing is sent; an empty string is `invalid-request`.
- **While a turn runs, the harness decides,** and `whileTurnRuns` says what happens:

| Provider | Trigger | Instructions | `whileTurnRuns` | What happens during a turn |
|---|---|---|---|---|
| Claude | the command `/compact [instructions]` | yes | `waits` | Sent. Claude Code holds it and compacts right after the turn ends; `compact()` resolves then. |
| Codex | `thread/compact/start` | no | `refused` | Not sent: Codex ends the running turn as interrupted when it takes the call, tool running or not. Refused with `invalid-request` and `refusal: 'turn-running'`. |
| Grok | `_x.ai/compact_conversation` (undocumented; Grok 1.0.116) | yes | `joins` | Sent. Grok compacts at once, inside the running turn, and the turn goes on. The compaction's events go on that turn, and `compact()` resolves when the compaction ends, with `turnId` the running turn; no turn of its own is recorded. Compacting mid-turn changes the model's context under the running turn; that is Grok's behaviour, passed on. Idle, it is a turn of its own as above. A second `compact()` while one is still unanswered is refused with `invalid-request` and `refusal: 'turn-running'`, and nothing is sent. |
| Cursor | the SDK's `summarize()` | no | `refused` | Tried: the SDK itself throws `AgentBusyError` while a run is active, and that becomes the same refusal, with the SDK's message. The log then holds a `compaction.started` and a failed `compaction.finished` with `refusal: 'turn-running'` and no turn. |
| Antigravity | — | — | (`compaction: false`) | A `/compact` prompt compacts (agy 1.6.4), with no compaction event; Hyper does not send it. |

  `joins`: the harness compacts at once, inside the running turn. `compaction.started` and `compaction.finished` carry that turn's `turnId` and the call's `commandId`, and `compact()` resolves with the compaction's end, before that turn ends. Idle, the call is a turn of its own, as for the other values.

  Codex has a gap of a few milliseconds: the provider checks its own state right before it writes, and a turn Codex starts by itself in that instant would be interrupted. It cannot be closed from outside Codex.
- **`compaction.started` and `compaction.finished` say what the harness said.** Each of these is absent when the harness did not give it: `commandId` (the `compact()` call the attempt answers), `trigger` (`manual` when the harness says so or the attempt answers `compact()`; `auto` only when the harness says so), and on the finish `tokensBefore`, `tokensAfter`, `durationMs`, `summary` (the whole summary the harness wrote, unchanged), `keptTurns` (how many turns before this one it kept messages of, word for word; null when it kept some and the turn they begin in is not known), `fallback: true` (the harness says the model could not write a summary and it kept a trimmed copy of the conversation instead), `unreported: true` (the harness accepted the request without an error and never said it compacted; only Grok) and `refusal: 'turn-running'` (the harness itself refused the request because a turn was running; nothing started). `by: 'stop'` on the finish means Hyper ended the attempt because the consumer stopped the session before the harness started the compaction; the harness reported nothing, and the outcome is `cancelled`. It is absent on every end the harness reported. Only Codex sets it, for a compaction Codex accepted and never started a turn for. Claude gives all of them, and only Claude gives `keptTurns`; Grok gives the token counts; Cursor gives the summary of a requested compaction and `fallback`; Codex gives none. Claude's summary used to be a `notice` of kind `conversation-summary`; it is now `compaction.finished.summary`, and `readTurns()` still returns it as a `harness-summary` part. A helper's compaction summary, which has no compaction event, stays a notice. Grok sends no start for a requested compaction, so its start and finish come from one frame and carry the same time; when Grok refuses the request, both come from its error reply, with Grok's words as the `message`.

**The default handoff is the active conversation, shortened.** A handoff is a message Hyper writes to a new agent, not a copy of the log, and the one place where Hyper cuts text by default. The whole of a long conversation is far more than the last agent still had in context. The log keeps everything.

- **It begins at the turn the harness last compacted in,** or the earliest one it kept messages of, at that turn's start, and never goes back beyond it. Only a compaction the harness confirmed counts (see `activeFrom`), and only while the turns that show it are still there: a restore that discards one of them brings the compaction before it back, and a `summarize()` that replaces one puts Hyper's summary there. A switch is not a boundary. Without such a compaction the whole conversation counts, as always on Antigravity, which reports none.
- **The harness's own summary comes first** when it gave one, whole, and a line says when earlier turns are left out. A summary from before that compaction is left out, also when both came in one turn: the newer one covers it, and without a newer one it is out of date. Codex and Grok give no summary, so there nothing stands for what came before.
- **Limits:** a message is cut at 1,500 characters and an answer at 3,000, each at its end, and of more than 60 turns it keeps the first 5, 15 spread over the middle and the last 40, with each gap marked. Summaries are not cut. Images are named, never embedded.
- **Recent tool calls** lists the latest calls from the handoff's range in their saved start order. The limits `recentToolCalls` (10), `toolArgsChars` (2,000) and `toolResultChars` (500) control the count and text lengths. The message, answer, argument and result limits count the characters kept. A cut field appends a marker such as `… [2,273 characters truncated]`. These limits also apply with `history: 'all'`, and `limits: false` lifts them all. Pass `toolDetails: true` to `readTurns()` to include saved arguments and results for `formatHandoff()`. Ordinary turn reads return the tool summaries without these fields.
- **It is the same text everywhere:** `handoff()`, the full handoff `switchSession()` builds when the destination's conversation is missing, the text of a restore that can't use a native prefix, what `ask()` gives a new conversation, the turns `summarize()` carries, and the turns a summarizer that can't be a fork is given. A delta handoff begins at the compaction or after what the destination last saw, whichever is later. For a restore or a summary, the rule applies to the turns on each side of its point.
- **To get something else:** `handoff({ limits })` changes the limits named, and `limits: false` cuts nothing and leaves no turn out. `history: 'all'` goes back to everything the conversation shows. Together, `history: 'all'` and `limits: false` give the whole history. `switchSession()` and `restoreTo()` take any text you write.

**The consumer chooses the handoff.** `handoff()` returns Hyper's default text without starting an agent; `summary: true` asks a temporary agent for a summary, and reports a failure without blocking the handoff. `summarizeRange()` asks for the whole conversation or the turns above or below a message; it returns the agent's complete text or a reason and failure. It refuses while a turn is running and leaves a stopped source stopped. Its optional `prompt` is asked in place of Hyper's own request, and `fallback: false` prevents starting a fresh summarizer if a fork is unavailable. `formatHandoff()` formats `readTurns()` parts with configurable limits; pass `original: true` to `readTurns()` to format turns replaced by saved summaries. It carries visible summaries in place of their replaced turns, the newest harness summary, and each turn's incoming messages and final answer, within the same limits as the default handoff; `limits` changes the ones it names, and `limits: false` lifts them all. It formats every part it is given: the parts you pass decide where it begins. `words` is a request to the summarizing agent, not a cut: `summarizeRange()` and `handoff({ summary })` ask for at most 300 words unless you name another number, and a `prompt` of your own is sent without one. A formatted message names image paths or URLs and counts images that have only data. The retired `template` option is refused; consumers can format their own text instead. `restoreTo()` accepts optional `handoff` text, saved exactly even with a native prefix; `switchSession()` saves exactly the text it is given; its optional `fullHandoff` is used if a missing destination conversation requires a fresh switch. A pending handoff accompanies the next prompt until a carrying turn succeeds. With the built-in providers it goes to the harness as an item of its own in front of the message (a separate content block or input item), never inside the message's text, so a command sent right after a switch still runs on Claude. A provider takes it that way by declaring `handoffAsItem` on its driver; for one that does not, Hyper puts the handoff in front of the message's text with a blank line between, so it is never dropped. Grok and Antigravity run a command only from the first block, so there a command that carries a handoff reaches the model as words; Cursor takes one text (see `send()`). `summarize()` fails without replacing the conversation if it cannot generate its summary; it keeps its recorded fields. It asks for a summary in one plain sentence; `prompt` is asked in its place and `instructions` follow either one. `writeTranscriptFile: true` also saves the summarized turns as a JSONL file and names its path in the handoff, before the final end marker. `includeUserMessages: true` adds collapsed turns after the summary; for caller-supplied text or a summarizer function the default is to leave them out, saving the supplied text exactly.

`summarizeRange()` accepts a cancellation signal. A fork command already sent may still create a copy in the harness after cancellation. A temporary summarizer that asks a question or requests permission cannot continue; the normal fallback applies.

`setHostTools()` changes tools in the same saved conversation. A changed result says whether they apply `now` or from the `next-message`; an unchanged result may say `skippedBusy` when requested. `now` is an immediate change that the provider's own mechanism has dispatched or acknowledged. It does not promise that every tool server behind it is running. Providers that cannot change tools live restart an idle agent, or refuse a busy one. Hyper does not queue a restart or start a turn. Tool, model and settings changes apply in order to what has been written to the agent; a message still waiting is sent with the latest choices when it runs. For a session with no saved handle or messages, the call prepares the tools for the first conversation. If tools are fixed, the provider does not support them, or resume is refused, the call throws and keeps the current conversation and tool configuration. To use a new conversation, call `startSession()` with a new session ID and the tools it should have. `handoff()` can build history text without switching or starting a conversation. The consumer can send that text itself. A session with a saved user message and no saved conversation handle cannot be continued. A session without any messages can start normally.


### Goals are the harness's own

A goal is a standing objective a harness keeps working toward until it judges it met. Hyper sets, pauses, resumes and clears one in the harness's own way, and reports what the harness reports. It never changes or refuses the consumer's goal and keeps no goal state of its own.

```ts
setGoal({ sessionId, objective, tokenBudget?, commandId? }): Promise<GoalResult>
pauseGoal({ sessionId, commandId? }): Promise<GoalResult>
resumeGoal({ sessionId, commandId? }): Promise<GoalResult>
clearGoal({ sessionId, commandId? }): Promise<GoalResult>

type GoalResult = { goal: Goal | null; turnId: string | null }

type Goal = {
  objective: string
  status: 'active' | 'paused' | 'halted' | 'complete'
  vendorStatus: string     // the harness's own word
  tokenBudget?: number
  tokensUsed?: number
  secondsUsed?: number
  raw: JsonValue           // the harness's goal, unchanged
}

{ type: 'goal.updated', turnId: string | null, goal: Goal }
{ type: 'goal.cleared' }
```

- **`setGoal()` and `resumeGoal()` start work.** That is what they are for. The turns the harness then starts are the agent's own work, recorded as `turn.started` with `startedBy: { kind: 'vendor' }`. No message is recorded for any goal call, also where the harness takes it as a typed command.
- **They resolve once the harness has taken the request,** not when the goal ends. `goal` is what the harness answered with: null after a clear, and null where the request is a typed command (the goal then arrives as events). `turnId` is the turn the request ran as, where it is one.
- `objective` is passed as given; empty is `invalid-request`. A goal that already exists is the harness's to replace or refuse. A repeat with the same `commandId` returns the first result and sends nothing twice.
- **`status`:** `active` the harness pursues it; `paused` someone asked it not to; `halted` the harness stopped by itself (a budget, a usage limit, a block); `complete` the harness judges it met. `vendorStatus` and `raw` always carry the original. A field the harness did not give is absent.
- **One event per harness report,** none invented and none merged. Codex reports after most items, so the counters move in many events. `turnId` is the turn the report belongs to.
- **`getSession().goal`** (and each `listSessions()` entry's) is the goal of the last `goal.updated`, read back from the log: null after `goal.cleared` or when none was reported, and absent for a provider that reports no goal state. Hyper does not ask the harness: on Codex asking would start the agent, which restarts its goal. A summarize, restore or switch starts a conversation with no goal; a relaunch of the same conversation keeps it. A fork has none.
- **While a turn runs:** `setGoal()` is refused with `invalid-request` and `refusal: 'turn-running'` on every provider, and with `invalid-request` while a question is open. Where the harness takes a goal call as a plain call (Codex), `pauseGoal()`, `resumeGoal()` and `clearGoal()` are taken at any time and a running turn finishes. Where it takes them as typed commands, `clearGoal()` is a turn and is refused while one runs: stop the turn, then clear.
- **Stop stops the turn and leaves the goal.** Nothing starts until the next message, and the next message resumes the goal. To end it, pause or clear it.
- **Starting a stopped agent can restart its goal.** On a harness that pursues a goal across turns, any call that starts the stopped agent (`send()`, `restartAgent()`, a relaunch for tools or settings) resumes the conversation, and the harness picks an active goal up again at once. `getSession().goal` shows it before the call; pause or clear it first to keep the agent still. Where the provider takes a pause or clear before it resumes (Codex), `pauseGoal()` and `clearGoal()` on a stopped agent start it with that call, so they start no goal work; elsewhere they start the agent first. Opening a manager still starts nothing.
- **None of the goal calls releases a Stop hold;** only a send does.
- **`support.goals`** is `false`, or `{ setStartsTurn, acrossTurns, state, pause, tokenBudget }`. A provider with `false` refuses every goal call with `unsupported-by-provider` and `capability: 'goals'`; `pauseGoal()` and `resumeGoal()` where `pause` is false with `capability: 'goalPause'`; a `tokenBudget` where `tokenBudget` is false with `capability: 'goalTokenBudget'`. Nothing is sent.

| Provider | Set | Pause, resume | Clear | `setStartsTurn` | `acrossTurns` | `state` |
|---|---|---|---|---|---|---|
| Codex | `thread/goal/set` | `thread/goal/set` with `status` | `thread/goal/clear` | false | true | true |
| Claude | the command `/goal <objective>`, a turn in which the work happens | refused | `/goal clear`, a turn | true | false | false |
| Grok | the prompt `/goal <objective>`, a turn in which the work happens | refused | `/goal clear`, a turn | true | false | true |
| Cursor, Antigravity | refused | refused | refused | (`goals: false`) | | |

- **Codex** (0.177.4): setting an active goal on an idle thread starts a turn within milliseconds, then a new turn after each one ends, until the model marks the goal complete, the token budget is passed (`halted`, `vendorStatus: 'budgetLimited'`) or the goal is paused or cleared. A pause or clear lets the running turn finish. A message sent while goal turns follow each other may be put into the goal turn that has just started; its `turn.confirmed` then names that turn. Codex takes a pause or clear for a thread it has not loaded, so for a stopped agent the provider sends it after Codex's `initialize` and resumes the thread after Codex has answered: no goal turn starts (seen live, 30 s watched after each). If Codex refuses the pause or clear, the thread still resumes and the call fails with that refusal, so an active goal may run.
- **Claude** reports no goal state, so `getSession().goal` is absent and no goal event is written. Between rounds its goal checker says why the condition is not met yet; that text is a `notice` of kind `goal-not-met`, word for word. A goal stays set after Stop, and the next message's turn is held to it.
- **Grok** reports its goal as `goal_updated` (undocumented, seen in 1.0.116); a reported `cleared` is `goal.cleared`. Its goal runs a planner, workers and a checker inside the one prompt, at a cost of a few hundred thousand input tokens for a one-word goal. `/goal pause`, `/goal resume` and `--budget` exist in its binary and are not offered until they have been run.

### Work the harness is holding

Harnesses can hold work outside the turn being watched: a command left running in the background, a monitor, a helper agent, a recurring or one-off schedule, a message waiting in the harness's own queue. Hyper reports it and offers the harness's own controls for it. Hyper never creates such work, runs no timer of its own and fires nothing.

- **`HeldWork`** is one item: `workId` (the harness's id), `kind` (`task` running now, `schedule` that will start work later, `queued` message the harness will start by itself), `state`, and only the facts the harness gave: the creating turn and tool call, a title, a task's command, exit code and output path, a schedule's `when` (`once` with `at` or `afterMs`, `every`, `cron`) and run times, a queued message's text and position. `raw` is the harness's own data. An absent field means the harness did not say; Hyper computes none from another.
- **`work.changed { work }`** reports a new or changed item; **`work.ended { workId, state, raw }`** ends one: `done` when it finished or expired, `failed`, or `cancelled` when a cancel ended it. Either can arrive with no turn open.
- **`listWork({ sessionId })`** returns each item with `from`: `harness` when the running harness answered for that kind, `record` when it comes from what the harness announced earlier (for kinds the harness cannot list, and for every kind when the agent is not running). A `record` item stays until the harness reports its end.
- **Controls** call only the harness's own mechanism: `cancelWork`, `cancelAllWork` (where the harness can only cancel everything; on Antigravity it is agy's own cancel, so it also stops a running turn, which ends `interrupted`, not `stopped`), `readWorkOutput`, and for queued messages `reorderWork`, `editWork` and `startWork`. They need a running agent and never start one, and they carry no `commandId`. `support.work` lists, per kind, what a provider can report, list and cancel, whether it reads output, which queued controls it has, what survives a restart, and `resumesOnReopen`: reopening the session can start held work by itself. A call the provider cannot make is refused with `unsupported-by-provider` and `capability: 'work'`.
- **Why a turn the harness started began**: `turn.started.startedBy.cause`, and the same `cause` on `turn.completed` when the harness says it only at the end: `{ what, workId? }` with `what` one of `schedule`, `task-done`, `monitor`, `queued`, `helper-done`, `goal`, `other`. It comes from the harness's own facts. The [provider support page](../../packages/hyper/docs/providers.md#provider-specific-details) describes when Hyper infers it.
- **Stop** ends the turn as before. What happens to held work is the harness's own behaviour, and Hyper reports each item's end as the harness gives it.

### What a harness says about its hooks

A harness loads the person's own hooks, and Hyper does not manage them. What the harness says about them is a `notice` with no `kind`. It is never a failure and changes no state; whether and how to show it is the consumer's choice.

- **`message`** is the harness's sentence, word for word. When the harness gave only a list of errors, it is those errors, one per line. On `hooks_changed` an empty list has no sentence, so `message` is that update's own name, `hooks_changed`.
- **`vendorKind`** is the harness's own kind for the message, or the harness's name for the update when it gave no kind.
- **`errors`** is the harness's list of errors, one string each, unchanged and absent when it gave none. On `hooks_changed` it is always present: the full current list, and the newest replaces earlier ones. An empty list means the load is clean. Grok may send that same list again, including an empty one.

Only Grok sends these (seen in 1.0.116). While a session opens it may say `Hooks loaded with 1 error. See /hooks or grok inspect.` with `vendorKind: 'load_errors'` and no list. The list comes when Grok reports that its hooks changed, such as after the folder is trusted: `errors: ["plugin stripe: skipped unsupported event 'PostToolBatch'"]`, with `vendorKind: 'hooks_changed'`, and `message` those errors, one per line. A clean report is the same notice with `message: 'hooks_changed'`, `vendorKind: 'hooks_changed'`, and `errors: []`, whether Grok omitted `load_errors` or sent an empty list. There is one notice per report, and Grok can report the same list twice. `vendorKind` and `errors` are optional fields, so an older Hyper reading the same log still gives the notice with its `message`.

### Codex wait and review activity

Codex's native `sleep` item appears as `tool.started` and `tool.completed` with the item and turn IDs Codex supplied. Both events carry Codex's `durationMs`. It is the requested sleep duration, including when the wait ends early. Codex's hook prompts, function call outputs and review markers also appear as tool activity. When Codex reports a native activity completion before the turn closes it, its completed event carries the original item in `structured`. A later completion for an activity already closed at turn end is available in raw history.

If an older Hyper takes over during an open Codex sleep, the saved tool can stay open after the turn and make `setHostTools` report the agent as busy until that agent exits.

### What a harness says about its MCP servers

When the harness reports the status of its MCP servers, Hyper writes one `notice` with no `kind`. It is never a failure and changes no state. A server that failed to start, or that needs a sign-in, is still also an `error`, as before.

- **`message`** is the harness's own name for the report. The harness gives no sentence for it, so `message` is that name and nothing Hyper wrote.
- **`vendorKind`** is that same name, verbatim. Claude's is its system init message's type and subtype as given, `system/init`. Codex's is its method name, `mcpServer/startupStatus/updated`.
- **`mcpServers`** is the full current list, and the newest notice replaces the earlier one. Claude's list is its system init array, in that order, unchanged: each entry is Claude's own object, including when `name` or `status` is missing or null, and any other field it gave. An empty list means Claude reported no servers. A list that contains an incomplete server is a different report. Codex's list is every server it has reported in the current app-server process. Each entry carries that server's `name`, `status` and any other fields Codex supplied, unchanged. A new app-server starts with an empty list.

Claude sends these (seen in 2.1.352) on its system init message, at each process start, and again when a later init carries the list. Codex sends these on `mcpServer/startupStatus/updated`. `vendorKind` and `mcpServers` are optional fields, so an older Hyper reading the same log still gives the notice with its `message`.

### File changes made by a shell command

`tool.completed.changes` lists the files a tool changed, when the harness says so. For a shell command most harnesses say nothing, and Hyper never works the changes out itself.

**Claude reports them when the person's own Claude has `bashEditDiffEnabled` on** (it is off by default; Hyper does not turn it on). Each file the command changed is then one entry: its path, `add`, `delete` or `update`, and Claude's hunks as the `diff`. This is what turning it on costs, measured on Claude Code 2.1.352:

- **Only in a git repository.** Elsewhere Claude sends nothing.
- **Time.** About half a second once per session, before the first command that can change files, and about a tenth of a second after each such command. A repository with 50,000 files was no slower. The model's next step waits for it.
- **Processes.** Claude runs git around each such command (8 processes for the first, 4 to 7 for each one after), in a git folder of its own; the repository's `.git` is not written to.
- **The model sees the same thing either way:** the same tool result and the same token counts.
- **Claude can answer `unavailable` for a command,** and then there are no changes on the event. What causes it is not known.
- A command that only reads gets no entry and costs nothing extra.
- **Claude may give hunks for only some of the files.** A file it names without hunks is an entry with its path and kind and no `diff`. Claude can also name fewer files than it counts as changed, and then the entries are not the whole list.

## 5. Hyper passes on the real thing

**Whatever an agent, a vendor or a tool gave Hyper, the consumer gets, unchanged.** Hyper is in the middle, so it can only be trusted if it never tampers with what passes through.

Hyper never:
- redacts, masks, or replaces a value with a placeholder
- removes, rewrites, blocks or flags content because it looks secret, unsafe or unwanted, including links such as `javascript:`
- drops or shortens content because it is large

That covers provider output, conversation content, links, images, diffs, tool results, errors, reports, logs, diagnostics, install output, session views and settings. **There is no code that looks for secrets or judges safety.** What to show, shorten, open or block is the consumer's choice.

Turning a vendor's messages into Hyper's events is not tampering, as long as every value is carried over as given. The vendor's original messages stay available as `raw`.

- A failed install reports the full error, including the installer's own output, exit code and duration.
- If something truly can't be carried, such as a single message over the keeper's 64 MiB limit, Hyper reports an error. It never leaves it out silently.

**What a consumer gives Hyper for a session is saved with the session, as given,** including MCP server keys. Restarting the agent uses it, and `getSession` returns it. The machine's own environment is read fresh at each launch, so an agent uses the current login. **Each provider removes the variables that would point its harness at a different account or backend,** such as API keys and base URLs, Without that, nothing about the harness can be relied on. It's a deliberate exception to passing everything on. That is for correctness: there is no special handling of secrets anywhere.

### Continuing a cut-off turn

A turn can end before the agent finished: someone stopped it, it failed, or the harness process went away. `send()` always works as the way on. Some harnesses can also carry on with no new message, and `continueTurn({ sessionId, commandId? })` asks for that. The consumer calls it. Hyper never does, not on open, not after a failure and not when a limit resets.

- **What it does.** The harness's own continue: Codex starts a turn with no input, the Cursor SDK resumes the turn from its last saved step. Hyper adds no text and no message.
- **How the work appears.** As a new turn with no `message.user`. Its `turn.started` carries `startedBy: { kind: 'continue', turnId }`, where `turnId` is the cut-off turn. That turn stays as recorded.
- **What it resolves with.** `handed-over` or `started`, as a send that starts a turn does. The outcome of the work arrives as the new turn's events.
- **What carries on.** What the harness kept. Seen live: Codex and Cursor do not run a finished step again, and both write text that was cut off again from its start.
- **`commandId`** is optional. A repeat with the same id returns the first outcome and never continues twice.
- **Stop holds.** A continue that the harness takes releases a Stop hold once its turn has begun, so waiting messages follow that turn. A refused continue leaves the hold, and so does one that is handed over until its turn's start is seen.
- **While the manager is letting go.** A `send()` made then is saved and goes out from the next manager, as `queued`. A continue has no such result and is never saved for later: it is refused with `hyper-unavailable`, and the consumer can call it again on the next manager.

It is refused, with nothing changed (no turn, no event):

| Case | Failure |
| --- | --- |
| The provider has no continue | `unsupported-by-provider`, `capability: 'continueTurn'` |
| A turn is running, a question or approval is open, or the session has no turn | `invalid-request` |
| The harness has nothing to continue | `invalid-request`, with the harness's own code in `vendorCode` and its sentence as the message |

The last row is the provider's, by its harness's rule. Cursor refuses by itself (`resume_not_interrupted` after a finished turn, `resume_nothing_saved` when the turn was cut before its first step was saved, `resume_missing_last_run`). Codex takes an empty turn start after any turn and would answer a completed turn's prompt again, so the Codex provider refuses after a completed turn.

`support.continueTurn` is `false`, or `{ afterStop, afterFailure, afterProcessLoss }`: whether the harness has a continue for a turn that ended each way. True means the path exists, not that every such turn can be continued. Codex and Cursor declare all three. Claude, Grok and Antigravity declare `false`.

**Hyper never prints.** A problem no call returns, such as a usage cache that could not be written, goes to the `report` function given to `createSessionManager()`. Without one, nothing is said. `serveSessionManager(hyper, { report })` does the same for a request that failed inside the serving process, whose caller gets the error as usual. A provider receives the function through `configure({ nodeBinary, report })`.

## 6. Interface decisions

- Three entry points: `@on-mission/hyperdrive` is what an app uses, `@on-mission/hyperdrive/providers` lists the built-in providers and reads one without a manager, and `@on-mission/hyperdrive/provider` is what a provider author builds with.
- One public manager is exported by `@on-mission/hyperdrive`. The served manager has the same session operations except local `detach()`. A local `in-browser` sign-in returns an optional initial URL, a promise for the first later link or null, and a completion promise. A lane that runs a vendor command can also return `output`, a promise for everything the vendor printed, as-is, once the sign-in ends; on Antigravity's code lanes it holds agy's "Signed in as … (plan …)" line. The served client receives only the initial result, with neither completion, output nor a later link; use `status()` to check the account.
- Approval requests reach the consumer. Approval outcomes can include `responded`.
- A background helper can use a consumer tool after the main turn ends. The call can have `turnId: null`.
- `handoff()` and `switchSession()` take the destination and the handoff fields declared in their public types. Shared settings carry over when the target model offers them; the consumer can pass settings to control the target selection. A failed attempt to open the destination leaves the source selection in place. `switchSession()` and `summarize()` refuse while a tool or helper is unfinished or a message is already handed to the agent. Queued messages that are only waiting stay queued through either, with the same ids, order and hold; they are not part of the handoff or summary, and they are delivered by the usual queue rules (after a switch, to the new provider).
- `status()` and `planLimits()` run on request. The consumer picks the provider and each operation attempts that provider directly.
- If the harness reports that a saved conversation is missing, Hyper returns the harness’s error and keeps the conversation. This applies even if the first message failed. Hyper never starts another conversation or resends the message on its own. The consumer decides what to do next.
- One manager at a time controls a data folder. Keeper ownership, the ordered record, and durable message dispositions let a later manager replay work without repeating it.
- **A conversation is a log.** A read, subscribe, send or session query costs what it returns plus a bounded walk from the newest end, an index or a checkpoint, never the length of the whole history. Work that must touch all of a history (a store migration, an index build) runs in the background, resumes where it stopped, and nothing waits for it. A whole read the consumer asks for (`read()` with no bound, `readTurns()` with no range, `summarizeRange()` over everything) costs the history it returns. Paths that still grow with the whole history are bugs, listed here until fixed: an `after` id older than the newest checkpoint or missing from the conversation, a page or position read on a store with no usable checkpoint, `summarize()`, whose saved record names every entry it replaces, `planSwitch()`, `handoff()`, `switchSession()` and an `ask()` asked from a handoff text when the harness never compacted, last compacted before the boundary was saved with the session, when the turn index doesn't reach that far yet, or when the part read from it can't prove the boundary by itself (a message, a late item or a summary there reaches back before it, or something there names a turn or a message older than the few the checkpoint for this read keeps), `planSwitch()`, `handoff()` and `switchSession()` in the rows that moved the session to another binding, all of which they read to find the conversation to go back to, a `summarizeRange()` or `readTurns()` from a message, and a turn range, when the session's turn index is missing, was built before saved history was rewritten, or can't answer that range exactly, and the first live delivery to an `after: 'end'` watch on a session with no saved checkpoint. A restore with a current, usable turn index reads the discarded range and the checkpoints and cuts it depends on. It enumerates retained turn IDs from the index. A fresh restore that needs a default handoff also reads the active turns before its point, or all retained turns when the harness had not compacted. A default handoff begins where the saved summary says the active conversation does. With a turn index it looks up the one checkpoint before that place and reads the log from there to its end, never the index's list of turns or of checkpoints. That checkpoint is a small one of its own, at most 64 KB however much came before it. When one would be larger (a recent turn that took thousands of messages, or settings with a very long prompt), it isn't saved and the whole conversation is read. When the index doesn't have that checkpoint yet (it is behind, was saved before this was kept, or lost that row), nothing of it is read, the whole conversation is, and the index is brought up to date in the background. Restore falls back to the whole conversation when the index is cold or cannot establish the cut exactly, including histories with repeated turn-start entry IDs or a discarded event ID that also occurs before the checkpoint. It queues index preparation in the background. The restore ID pass saves its history row cursor with each batch. Foreground turn and message-range reads keep any turn-index extension in memory for that request and queue index publication.

### Asking a side question

`ask({ sessionId, prompt, signal? })` asks with the conversation's context and returns `{ text, usage? }`. The conversation doesn't change: no entry, no turn, and its agent never sees the question.

- **It runs in a temporary fork,** with the same model, settings, tools and folder, and `prompt` is sent as given. Where the conversation can't be forked (Cursor, a handoff still waiting after a switch, or a stopped Claude or Grok agent), it runs in a new temporary conversation that gets the handoff text first. A fork that is offered and fails throws; Hyper doesn't try the other way.
- **It never starts a stopped agent.** Codex and Antigravity fork a stopped agent's saved conversation; Claude and Grok fork only through the running agent.
- **The session must be idle.** Otherwise the call is refused with `refusal: 'turn-running'`. Once the fork is open, messages to the session don't wait for the answer. A question that gets the handoff text instead sees the conversation as it stood when it was asked, and messages don't wait while that text is built.
- **It can act.** The fork has the session's tools, so a question that leads it to edit a file edits the file. A host tool it calls gets this session's ID and `turnId: null`.
- **Nobody is there to answer it.** If it asks a question or for permission, the call throws.
- **`usage` is the only place the question's cost is reported,** in the shape a summary's usage has. It is absent when the harness reported none.

**Temporary sessions**, for side questions and for summaries, are never in `listSessions()`. They are deleted afterwards, with the harness's own copy where the provider can delete it. One left by a crash is deleted in the background at the next open. When the harness's copy can't be deleted, the failure goes to `report` and is tried again at each open until it succeeds. When the harness may have made a copy and nothing says which one, that goes to `report` too, and Hyper deletes only its own part. Two waits are not reported when they begin:

- **A harness that hasn't answered the fork.** Cancelling returns at once and frees the session, and the hidden session stays until the harness answers or its agent ends. Opening again waits again while that agent still runs. Hyper sets no time limit: ending an agent in the middle of a fork can leave a copy nothing can name.
- **A fork that was recorded but not sent** (Claude and Grok, after a crash between the two). It can't be told from one the agent has yet to answer, so cleanup waits while the main agent runs. When that agent ends, the copy is reported as one nothing can name, and the hidden session is removed.

### Calls and options not described elsewhere

- **`planSwitch({ sessionId, provider, model? })`** says what a switch would hand over, without building any text: `mode` (`full`, or `delta` when the target provider has already seen part of the conversation), the first and last turn, the last entry the plan was read through (`throughEventId`), and the target model's context window, null when it isn't known.
- **`switchSession({ throughEventId })`** is required: pass the one `handoff()` or `planSwitch()` returned. If the conversation has moved on since, the switch is refused with `refusal: 'stale-handoff'`.
- **`forkSession({ sessionId, throughTurn?, ephemeral?, copyHistory? })`** copies the conversation into a new session on the same provider and returns its ID, leaving the source as it is. `throughTurn` ends the copy with that turn; without it the copy has everything. `ephemeral: true` asks the harness not to keep the copy in its own saved conversations; the result's `ephemeral` says what the harness did. A running turn can't be forked. On Claude and Grok a stopped agent is started to make the copy; on Codex and Antigravity it stays stopped.
  `copyHistory` defaults to `true`. With `false`, Hyper saves the fork marker as the child's first row and saves only the child's own entries from then on. The provider makes the same native fork with the same requested cut, so the agent starts with the context its harness gives it. `forkedFrom` reports the parent, binding and requested turn. For a latest fork without copied history it also reports the parent's captured `epoch` and `through`. The origin survives parent deletion. Reading the earlier history requires the parent to still exist. Hyper reads back the one child row containing the marker to report the vendor-confirmed ephemeral result. An older served endpoint refuses this request if it lacks support for forks without copied history.
  An ephemeral Codex fork lives in its running app-server. Changes that require resuming it in a new process are refused while the original agent can still be used. After that process exits, a send fails with `conversation-missing`. If the send was queued, the failure arrives as `message.resolved`. Releasing a held queue on that fork resolves its waiting messages with the same failure and returns `released`.
  `read()`, including raw reads, begins at the child's fork marker. `readTurns()` and a handoff use only the child's own turns. A switch or restore of an unseeded child carries only the child's own turns. A consumer who wants earlier context can read the parent explicitly and pass text. Hyper never fetches the parent's history implicitly for these operations.
  A through-turn fork without copied history can return refusal `fork-index-not-ready` before starting an agent or asking the provider to fork. Hyper queues the turn index and the consumer can retry. A cut requires a confirmed vendor turn ID. Some older turns need the bounded history check to resolve that ID, and Hyper refuses the cut if the check cannot establish it.
- **`summarize()` doesn't start a stopped agent to write the summary.** It forks the conversation where that needs no start, as `ask()` does, and otherwise gives a new temporary conversation the active turns to summarize, as the default handoff writes them.
- **`summarize({ summarizer })`** chooses who writes the summary: `{ provider?, model?, settings? }` for a temporary agent of your choice, or a function that gets the turns and returns the text. A function can't be sent over an endpoint. `summary` skips the summarizer and uses your text.
- **`usageHistory({ timeZone, since? })`** reads the harnesses' own history files when called. `timeZone` is an IANA name; days are counted in it.
- **`hostTools.helpers`** says what a harness's own helper gets when it calls one of your tools: `'allow'` runs the call, `{ refuse: text }` answers it with your text.
- **`hostTools.timeoutMs`** and `toolTimeoutsMs` set a deadline for a call. Without them there is none. At the deadline the call's `signal` aborts and the model is told that the tool did not finish; `messages.timeout` replaces that sentence.
- **`loginShellEnvironment: true`** reads the environment of the person's login shell and merges it into this process's environment. Use it in an app started from a desktop, which doesn't get what the shell's profile sets, such as `PATH`. It has no effect on Windows.

## Verification

The standard suite exercises public sessions across providers. Offline fixture tests replay recorded frames and assert that the expected events survive the public projection. The test suite also covers queue release, detach and reattach, process loss, caller attribution and independent provider failures.

An entry ID is unique within a conversation. If damaged history contains a duplicate ID, resuming after that ID starts after its last occurrence.

An ID read can seek through a compatible reader or message-tail checkpoint near the requested entry. A missing checkpoint, or an ID absent from the checkpoint's suffix, can still require scanning older history.

**Hyper brings its own saved data up to date when it opens a folder.** Each session store keeps its shape version; opening the folder (after taking it over from any earlier Hyper, before any agent is attached) migrates every older store, each in one transaction, without touching what running agents' Keepers rely on, so an update never needs agents stopped for a data change. `storesToMigrate(dataDirectory)` lists the store files that will be migrated, from their version numbers alone, so the consumer can back them up first and show progress; the `onStoreMigration({ done, total, doneBytes, totalBytes })` option reports it while it runs: stores done of the total, and their file bytes, since one large store takes as long as many small ones. Nothing is reported inside a single store. A store that cannot be migrated is left as it was and only its session fails, with `store-migration-failed`; a store newer than the build, or older than the oldest migration it still carries, is refused with a message saying so.

Store steps 9 and 11 can record a deferred repair. First use repairs the affected saved history in batches and clears derived caches only when the repair changed saved data. A version-12 build that ran these steps eagerly cannot recognize a pending repair from a newer build. Before rolling back to such a build, open affected sessions with the newer build and let their first reads finish, or restore the backup taken before upgrading the stores.

Store step 13 adds empty raw history chunk storage and a format discriminator. It leaves existing raw rows intact. A version-12 build refuses a version-13 store. Rolling back across this step requires a backup from before the upgrade.

Hyper is the sole writer of session stores while the session manager holds the folder lock. It caches views of frozen past incarnations by file identity. Close the session manager before making external in-place edits to a frozen store, then reopen it to refresh the cached view. A store with a WAL file is read fresh while that file exists.

`getSession().failure` (and each `listSessions()` entry's) is null while the session's agent can be driven. Otherwise it gives the code, the message, and what the consumer may do: `restart-agent` means `restartAgent({ sessionId })` stops the old agent and its Keeper and starts a fresh harness on the same vendor conversation, never a new one, sending no message. When the store cannot be opened, both reads return only the directory's session ID, `state: 'failed'`, and a `store-migration-failed` failure with empty options. An agent on a Keeper protocol this build doesn't speak is reported as `incompatible-keeper` with `restart-agent`. A restart without a saved resume target is refused before stopping the Keeper. A session without a failure returns `{ restarted: true }` immediately. Concurrent calls share the in-flight restart. Hyper restarts only when the consumer requests it.

`getSession().lastTurn` is the `turn.completed` entry of the last turn that ended, as `read()` shows it, or null. `leftAtOpen()` describes what the manager found when it opened; a fork has no last turn until it ends a turn of its own, and `lastTurn` may report a completion that `read()` still holds behind an open approval. It is also null if the saved data for that turn cannot be read. Its `seq` is available once the sequence projection has released that completion within the current epoch.

A read with `raw: true` reports damage it encounters when decoding vendor payloads, including a missing or modified chunk. Display reads report damage to displayed entries and any raw decode failures they encounter while older rows are missing slot metadata. Once a vendor row has a valid slot layout, a display read uses its keys without reading the vendor BLOB and cannot report damage detectable only by decoding that payload. A part covers only the rows it reads.

`read({ messages: N })` returns the last N messages and their surrounding entries; a message is `message.user` or `text.completed`, and `before` or `after` selects a part around a message entry id. A part ends right after a message. A read that reaches the end of the conversation also includes what follows the last message. It returns `{ older, newer }`; `after: null` starts from the beginning, so reading before a message and then after the last message returned (or after null) includes that message.

Without a prepared index, a recent read walks the saved history in pages. A `before` fallback finds the last matching message before collecting its window. The message count bounds the number of messages returned. A window can include many entries between messages or after the last message, and an unresolved approval can hold a suffix in the projection. There is no byte limit implied by `messages`.

Store step 12 creates an empty message index. First use of an older store queues resumable background preparation. Existing reads use the recent cache or walk in yielded pages until a compatible checkpoint can serve the window. A slow whole-walk message page reports `path=whole-walk reason=no-checkpoint`. The background worker advances compatible checkpoints after durable commits. It parks sessions with foreground history reads or Keeper commits so other sessions can advance. It coalesces writes until a checkpoint is due or the session has gone idle. Its target is a checkpoint within 512 saved rows of the head once it catches up. A pending approval can keep the last eligible point farther back until it resolves. Indexed windows seek by projected message position and replay from the preceding checkpoint. When the index is briefly behind, a page can project the bounded suffix from a compatible point. Rows in that window with missing raw-slot layouts use the legacy decoder. The index is independent of the recent-message and reader caches.

For a typed entry window, pass `read({ sessionId, types, entries: N, before?, maxDecodeBytes? })` with a positive count and a nonempty type list. It selects the newest matching entries before the optional exclusive `{ epoch, seq }` and delivers them oldest first. Use the first emitted entry’s `{ epoch, seq }` as the exclusive `before` cursor for the next older window. Without `maxDecodeBytes`, a ready page delivers up to N matches without a reconstruction limit and yields between bounded steps. Pass a positive integer `maxDecodeBytes` to limit the bytes of source data reconstructed in one call. Hyper charges conservatively for distinct replay ranges and raw source rows and may shorten the page with `older: true`. An older index may lack a byte bound for a source. When compatible coverage contains a match, the page always delivers its newest match, even if that match alone exceeds the budget or has an unknown cost. This form excludes `messages` and `after`. An epoch mismatch returns `reset: true`. If the background index cannot establish the requested window yet, Hyper returns `ready: false` and delivers nothing. Successful entry windows return `ready: true`, even when there are no matches. They seek by type and release position. Packed coverage stores positions. Entries come from bounded checkpoint replay or exact source references, with separately prepared chunks for exceptional entries. The private tables keep the store version unchanged. During replacement, legacy and packed coverage can coexist in the root SQLite file. The file keeps its peak size after retirement and SQLite reuses the freed pages. On the 01a27165 packed build the coexistence peak was about 602 MB. An entry window never waits for preparation or walks the whole conversation.

Store step 15 creates empty metadata tables. New batches store their raw source keys alongside the display row, and older batches gain those keys lazily in the background. The keys preserve the positions of filtered frames without loading the vendor payload. A display message window can omit `seq` and `through` while older metadata is preparing. Set `raw: true` to read the saved vendor frames.

`read({ types })` delivers only entries of those types, in the same order and with the same ids as the full read filtered to that list. The snapshot, `after`, `before`, `historyVersion`, `older` and `newer` are that read's. Hyper does not fold, summarize, or pick a latest: a consumer whose fold reads a type it did not ask for gets the wrong answer. `messages` still counts delivered messages, the messages the type list kept. `subscribe({ types })` uses the same list for its replay and its live entries.

An unbounded read whose `types` includes `raw` scans the whole log and filters the result. Set `raw: true` to include vendor frames as well as diagnostic raw entries. A store written before the type index existed gains an empty type table during migration. The first indexed read fills it through the read's snapshot, decoding one row at a time and yielding between transactions based on both row count and decoded bytes. A single large row is still decoded whole. An unbounded read that cannot use the table scans the whole log and filters.

`historyVersion` is an opaque token for a session's history. `getSession()` returns the current one; `read()`, `readConversation()` and the return value of `readTurns()` return the one of the version they read: a read that starts again because saved rows were rewritten returns the new one. It changes with every change to what a read of the session returns: appended entries, rows rewritten in place (a fork's seed, a store migration), and summarize, restore or a switch replacing the conversation. It also changes when a Hyper update changes what reads return for the same history, so a cache does not outlive the reader that made it. Compare two tokens for equality only. A whole read (`read()`, `readConversation()`, or `readTurns()` with no range) is cacheable by this token: keep the result with the token the read returned, and reuse it while `getSession().historyVersion` still equals that token. The token never runs ahead of the read that returned it, so a change during a read shows as a new token on the next check. Through an endpoint whose server predates it, the field is absent: such a read is not cacheable. Store step 8, which adds the counter behind it, changes no saved content.

**`activeFrom` says where the active conversation begins:** what the harness still has in context since its last confirmed compaction. `getSession()` returns the current one; `read()`, `readTurns()` and `readConversation()` return the one of the same version as their `historyVersion`. Through an endpoint whose server predates it, the field is absent.

- **The position:** `entryId` is the message the first active turn answers, or that turn's `turn.started` when it answers none. `seq` lies at the end of the saved row before it, so a read from there can begin with a few entries that were saved in the same row and come before `entryId`: never less than the active conversation. It is in the same numbering as every other `seq`, which never restarts: `read({ after: { epoch, seq } })` returns the active conversation, and a page `before` that position is what came before it. `turn` is the turn's ID, absent in a session with turns from before this was kept.
- **The evidence:** `{ type: 'compaction', entryId }` names the `compaction.finished` that says so. A failed, cancelled or interrupted compaction, or a helper's, never moves it, and neither does one with `fallback` or `unreported`, one with `keptTurns: null`, or one whose turn the log doesn't have. One that names no turn counts for the last turn, once that turn is over. A compaction reported after the next turn began belongs to the turn it names. A completion of `compact()` that Grok's answer alone gave, saved before `unreported` existed, doesn't count either: it has none of the counts Grok's own notice gives. The event itself is read back as it was saved, without `unreported`.
- **A whole turn:** it begins at the turn the harness compacted in, or at the earliest turn it kept messages of (`keptTurns`).
- **`'unknown'`** means no confirmed compaction is known: the harness never compacted, gives no signal (Antigravity), last compacted before this was kept, or kept messages of a turn it can't name. Treat the whole conversation as active.
- **A switch, restore, summary or fork carries it along.** It stays while the turn it begins with, the turn the harness compacted in and the last turn begun by then are all still shown. When a restore or a summary takes one of them away, the compaction before it counts again, or it is `'unknown'`.
- **Nothing is hidden by it.** A read returns the same as before, and "the newest N" may reach past it. The default handoff begins at the same turn.

It is saved with the session as the log is written, so no history is read to answer it.

When the epoch changes during an ordinary full `read()`, Hyper can finish delivering the page already materialized from the pinned snapshot and rejects before fetching the next page.

### Conversation positions

Each entry from a full read, a sequence-cursor read, or `subscribe` has a `seq`, a safe integer strictly increasing in the order Hyper delivers entries. Positions have gaps. Raw entries, diagnostic entries, and synthesized state entries take positions even when a reader filters them out. All readers see the same position for an entry in the same `epoch`.

Full and sequence-cursor reads return `epoch` and `through` from their snapshot, including when they return no entries. `through` is a position in the same numbering as `seq`, comparable with seqs within an epoch. It may exceed every returned entry's seq and need not be any entry's seq. Resume with `after: { epoch, seq: through }`. Never look up an entry by it. Untyped ID suffix reads also number entries when using the canonical projection. Indexed `messages` reads return the snapshot epoch. A tail read can omit `seq` and `through` while the index is unavailable or warming. A read that finds no usable index queues background preparation. An explicit position read can obtain a position from the saved history. Typed reads without a sequence cursor omit sequence fields except for warm `messages` windows with a type filter. When a page stops inside a saved row, `through` covers only the prefix that page read. `getSession()` reports the exact `lastSeq` of the last released entry from the same snapshot as its `epoch`, or null when no entry has been released. The field is absent while the exact position is unknown.

Pass `after: { epoch, seq }` to a read or subscription to continue from a saved position. The entries are exactly the full read's entries after that position, with the requested filters applied. An unknown epoch or a position beyond the head returns `reset: true` with the current `epoch` and `through`, and no entries. For a sequence subscription those fields are on the callable unsubscribe result. If its epoch changes later, the subscription ends before delivering another entry and calls `onDrop` with reason `epoch-changed` and the `lastCursor` it delivered, or null if it delivered none. Passing an entry ID to `after` still works.

A sequence subscriber can receive the same admission metadata before replay using `onPosition`.

Pass a positive `entries: N` with `after: { epoch, seq }` to cap a forward position read. It delivers at most N entries after filtering, in order, and excludes `before` and `messages`. `newer` means the snapshot contains another matching entry. Resume with the returned `through`, which is the last delivered sequence when there are entries, or the snapshot head on an empty page. Finding the next match or proving there is none walks the intervening rows, even with a sparse filter. When a checkpoint is missing, the first read can replay the prefix and queues preparation in the background. While the index warms, Hyper can retain one small in-memory continuation per session. A next page with the same position, snapshot and filter can resume the fold. Large folds are replayed from the available checkpoints or saved history. The served endpoint uses a distinct operation, so a server that lacks support rejects the capped request.

An epoch is opaque and compared for equality only. Appends and ordinary compaction, restore, switch, or promotion preserve it. Rewriting or deleting saved history, inserting into an old position, changing an existing replacement, losing a segment, or changing the projection logic can change it. A fork has its own epoch. Hyper refuses sequence requests that exceed safe-integer capacity with `sequence-capacity`. ID-based reads remain available. A served endpoint predating sequence positions may omit the new fields.

When `getSession().lastSeq` is non-null, `lastEntryId` names the last entry released at that sequence in the same history snapshot, including vendor raw frames. The sequence head can use established raw slots without decoding their payloads. If decoding a payload reveals damage such as a missing chunk, an explicit raw read can return a diagnostic instead of the entry named by that slot, and its IDs and sequence positions can differ from the sequence head. An open approval can still hold entries beyond the released end. While the sequence head is unknown, `lastSeq` is absent and `lastEntryId` is a saved anchor that may be older, or null when one is unavailable. Position reads and subscriptions can establish a sequence head. Getting a session view reports an already established position without replaying history.

`subscribe({ sessionId, after: 'end' })` starts watching at the current saved head without replaying entries or decoding vendor frames at admission. The return value and `onPosition` report `{ epoch, through }` from the same snapshot, with `through` at the last slot of the head row. The listener receives only entries released by later rows, with their usual sequence positions. An approval held at admission can release earlier saved entries in a later row. When the live fold is cold, a later commit prepares it in yielded pages from the newest compatible checkpoint, using raw slot metadata where available. If no compatible checkpoint exists, this priming replays from the start of the log in yielded pages. If a raw listener receives a held vendor frame, Hyper reads its original payload on delivery. An epoch change ends the watch with `onDrop`. The value `'end'` is reserved for this subscription mode.

Work still open at `session.forked` stays with the original conversation.

`vendorTools.memory: 'off'` asks the harness to turn off its own memory while keeping ordinary file tools and instruction files such as `CLAUDE.md` and `AGENTS.md` available.

Older Hyper versions cannot read a session saved with `vendorTools.memory: 'off'`, or a list containing that session.

A session's context was summarized or compacted when `session.compacted` arrives (Hyper replaced turns with a summary) or `compaction.finished` with outcome `completed` (the harness compacted, by itself or because `compact()` asked). A switch or restore isn't a compaction and has its own event. After `interrupted`, the harness's real outcome can still follow with the same `attemptId`. Hyper reports what the harness says: Antigravity sends no compaction event, and the Cursor SDK seems not to pass on a compaction it starts by itself.

## Host-tool variants

A host tool must settle promptly when the `signal` passed to its handler aborts. Stop can wait for the turn while a host tool is still running; Hyper does not answer for the tool on Stop. When a pending call’s signal aborts during Stop, the manager reports it and how long it took to settle after the abort.

A new host tool-set name takes effect when the agent restarts. This requires an idle agent; a busy agent is refused, or skipped when `ifBusy: 'skip'` is set.

A host tool returns `{ text, images? }` or `{ error }`. `images` are what `send()` takes, each `{ path, mediaType? }` or `{ data, mediaType }`; a path is read when the tool returns, and a file that cannot be read fails the call with the read error. Hyper hands the harness the text and then each image as an image, in order, on every provider, whatever `support.toolImages.hostTools` says, and passes on the harness's error. The call's `tool.completed` carries the same images.

A host tool may say `permission: 'allow'`: its harness then runs it without asking, at every permission level, through the harness's own allow configuration. Hyper never answers an approval for it. Without it, or with `'harness'`, the tool follows the harness's own permissions like any other tool; on Codex this means host tools ask under stricter levels, where they were approved before. A person's own deny or ask rules still apply as their harness ranks them. Changing which tools are `'allow'` restarts an idle agent and is refused for a busy one. See [provider-specific details](../../packages/hyper/docs/providers.md#provider-specific-details) for harness limitations.

A consumer may give a host tool an `id`; when omitted, its ID is its `name`. IDs must be unique across the consumer's declarations. Different IDs may have the same model-facing name, but a session may select at most one tool with that name. `startSession().hostTools`, `setHostTools().hostTools`, `getSession().hostTools`, and `toolTimeoutsMs` use IDs. The harness sees the name and selected schema; the consumer's handler receives the selected ID in `tool`, with the matching validated input. A provider can carry the selected ID in its tool-call fact so the call keeps that variant across a change. If it omits the ID, Hyper uses the session’s selected tool with that name; during a live swap this may be the newer variant. An older Hyper taking over a session that uses IDs may not preserve its selected variant. A call to a tool the session wasn't given is answered with "No such tool", also when a custom provider reports it.

A session accepts `harnessOptions` as a map from provider ID to that harness's native options object. Hyper saves the complete map, sends only the active provider's entry, and carries the map across provider switches. `changeSelection` replaces the map when given; omission keeps it. An active entry change relaunches an idle agent and is refused while busy. A provider protects only the option paths Hyper writes itself, such as the folder, the model and the session's MCP servers, and refuses those by name; everything else reaches the harness as given. A path can lie inside an object: Claude's `settings` is the consumer's, apart from `settings.fastMode` and `settings.permissions.ask`, which Hyper writes over it. Given as a settings file path, it passes unchanged, and a start where Hyper has to write one of its two paths is refused as `invalid-request`. Claude's `settingSources` is the consumer's too: given, it replaces what Claude loads of the person's user, project and local settings, and an empty list loads none. A provider with no carrier refuses its entry and names the keys. The harness decides whether to accept the options; Codex may ignore unknown config keys. An older Hyper can read these sessions, but does not apply or retain options recorded in newer selection events and may lose them on a later replacement.

Without options, a provider starts its harness as the person's own install of it runs: with their user and project settings, such as skills, rules, instruction files, hooks, plugins and MCP servers. Hooks and MCP servers from those settings start with the agent. Cursor's `local.settingSources` in `harnessOptions` replaces what Cursor loads, and an empty list loads none. Exceptions: Grok holds back a folder's own setup until the person has trusted the folder in Grok: its commands, skills, MCP servers and instruction files (seen), and per Grok's documentation its hooks, LSP servers, permission rules, `[env]`, plugins and workflows, and the person's own hooks too. Grok asks through an `approval.requested` with `subject.kind: 'folder-trust'` (see *Approvals are passed on, not judged*); the session runs without that setup until the answer is yes, and a yes is saved by Grok for every later Grok session in that repository. A person who wants no gate sets Grok's own `GROK_FOLDER_TRUST=0`, which Hyper passes through, and Grok then asks nothing. Antigravity has no folder trust: it applies a new folder's rules and skills at once. It starts without environment variables that begin with `GEMINI_`, `GOOGLE_`, `CLOUDSDK_`, `GCLOUD_`, `AGY_` or `ANTIGRAVITY_`, so a setting the person gives it that way is not applied.
