# Changelog

All notable changes to `@on-mission/hyperdrive` and its Keeper packages. The project follows [Semantic Versioning](https://semver.org); while on 0.x, a breaking change raises the minor version.

## Unreleased

- While a paced typed index build rests, other sessions' background work runs; the build keeps its progress and resumes when the host is idle. A read of that session ends its rest at once.
- New forks always save a fork marker followed by the child's own history. The provider still makes its native fork. The `copyHistory` option is removed, and existing copied children remain readable.

- A long startup catch-up keeps saving in batches past finished turns. A batch that ends a turn settles it as a live save would, in the same order, so nothing is settled early, lost in a crash or sent to the agent twice. A handoff's delivery is also recorded with the save that carried it, and finished on reopen even when the agent has gone.
- A Grok MCP request in URL mode offers `accept` (no content), `decline` and `cancel`, as its form mode does. A request in any other mode keeps the options Grok gives it.
- The report gets a `Background work` summary every 60 s while background jobs run: per kind (index, typed coverage, derived copy, startup catch-up), how many finished, their wall and CPU time, rows and bytes, how often they yielded or paused, the session that used the most CPU, and the queue length. A job over the slow threshold gets its own `Slow background job` line.
- `restoreTo()` a few turns back on a long conversation no longer reads the whole history when the turn index is slightly behind: it extends the index's latest checkpoint with the few newest rows, and an ordinary index refresh no longer disables the indexed restore path. The restore diagnostics name why a restore fell back to a full read, with the rows decoded.
- A Grok plan exit offers `approve`, `changes` (with a note for the model) and `abandon`, and an MCP form from Grok offers `accept` (with `contentSchema` when it has fields), `decline` and `cancel`. Each is the reply Grok reads for it; before, the request had no choices, so `answerApproval()` needed a raw response.
- Antigravity's status and catalogue reads keep their answer when deleting their temporary conversation fails; the failure is reported as a diagnostic with agy's full output. A refused delete is retried a few times, each attempt checking again that exactly that conversation is the target, and concurrent catalogue reads share one probe. It used to fail the whole read at startup when two probes ran at once.
- The getting-started guide explains which Node.js and Electron runtimes can read a saved Hyper data folder and how a runtime downgrade affects saved values.

- A session's derived message file that was flagged as possibly damaged, but whose check passes, is kept only if its mark is valid for this boot; otherwise it is built again and reported. It could be left unusable, silently, after a crash on Windows. Hyper also reports why it set a derived file aside.

## 0.2.3

- A long startup catch-up saves what it reads in batches of about 1,000 rows, instead of one large save at the end that could hold up the manager. Batching stops at the first finished turn, which is still saved with the final commit.
- The slow-work report for message-tail saves names the file each index save wrote and its page count before and after the commit.
- Claude usage is priced for `claude-opus-5-6` and `claude-sonnet-5-6`, at the same rates as the 5.5 models. It used to report no cost for them.
- The manager opens once it has reconnected to every running agent, without waiting for each one to read what it recorded while the app was closed. A session still doing that has `catchingUp: true` in `getSession()` and `listSessions()`; its saved history reads and subscriptions work, and messages sent to it are saved at once and delivered in order once it has caught up. `createSessionManager({ onCaughtUp })` is called once per session when it is done, also when it failed or the agent had exited. Calls that need the agent, such as a switch or fork, wait for it. The `Startup phases` report adds a histogram of how long sessions took to catch up.
- Hyper refuses changes that would restart an ephemeral Codex fork, so its running agent can still take prompts. If that agent exits, a queued send reports `message.resolved` with `outcome: 'failed'` and `conversation-missing`.
- A default handoff ends with the conversation's recent tool calls: the newest 10, each with its arguments (up to 2,000 characters) and result (up to 500). `recentToolCalls`, `toolArgsChars` and `toolResultChars` change these limits, and `limits: false` lifts them. `readTurns({ toolDetails: true })` includes tool arguments and results in its parts.
- Text a handoff shortens ends with how much was cut, such as `… [2,273 characters truncated]`. It used to end with `…`.
- `vendorTools.questions: 'off'` on Grok starts Grok with `GROK_ASK_USER_QUESTION=0`, which removes its question tool. Verified on a live turn: the model does not call `ask_user_question`, and a helper started with the switch on finds no question tool either.

## 0.2.2

- `forkSession({ copyHistory: false })` makes a fork whose saved conversation starts at the fork: nothing of the source's history is read or copied, so it costs the same however long the source is. The harness still gets its own full copy. Reads, handoffs, switches and restores of such a fork see only its own turns. Through an older Hyper server the call is refused, never sent without the option. Without `copyHistory`, a fork copies the history as before.
- A typed index build rests after each slice for as long as the slice took when no other work is waiting, so a first build on a long session uses about half a core. Waiting work is never held for it.
- The `Slow store work run-ready` report says where a slow catch-up spent its time: before it, reading, folding, committing and after it, with the rows and bytes it caught up.
- A busy session saves its restart copy of the message index at most once every five minutes, unless the index is new. It used to save one each time the index moved past 1,024 rows.
- When an MCP server asks the person to fill in a form on Codex, `accept` has a `contentSchema` and `answerApproval()` takes the values as `content`, as on Claude. It used to offer `accept` only for forms without fields.

## 0.2.1

- The message index is saved in a new file, `derived.sqlite`, in each session's folder. Saving it no longer waits for the disk to sync, which could hold up the whole manager on a busy disk. The first use after this update copies the existing index into it. After the computer restarts, Hyper starts from `derived.saved.sqlite`, a copy it saves while a long session is quiet, and adds the rows since then. A session without a usable copy builds its index again in the background. On Windows, Hyper keeps an ID to recognise a restart in the memory-only registry key `HKCU\Software\HyperdriveBoot`.
- `getSession()`, `read()`, `readTurns()` and `readConversation()` return `activeFrom`: where the active conversation begins, as a position in the usual numbering with the compaction that says so, or `'unknown'`. What reads return is unchanged. A session last compacted by an earlier version says `'unknown'` until its next compaction.
- `compaction.finished` has `keptTurns`: how many turns before this one the harness kept messages of, when it says. Only Claude does.
- `compaction.finished` has `unreported: true` when the harness accepted `compact()` and never said it compacted. Only Grok does this. The outcome is still `completed`.
- A default handoff begins at the turn the harness last compacted in, after the harness's own summary when it gave one, and is shortened: messages at 1,500 characters, answers at 3,000, and 60 turns at most. In 0.2.0 it handed over every turn whole. This is the text of `handoff()`, of `restoreTo()` without a native prefix, of the turns `summarize()` carries, and of what `ask()` gives a new conversation. `limits` changes the limits and `limits: false` shortens nothing, both within the active turns; add `history: 'all'` to go back to the start.
- `formatHandoff()` takes `limits: false` to leave nothing out.
- A summarizer that has to start as a new conversation is given the same text. In 0.2.0 it got every turn whole, with tool calls and their output. A summarizer function still gets those.
- `summarizeRange()` asks for at most 300 words, or for `words`, but not when you give a `prompt`.
- When an MCP server asks the person for input on Claude, the approval has the choices `accept`, `decline` and `cancel` (it had none, and took only a `response`). For a form with fields, `accept` has a `contentSchema`, and `answerApproval()` takes the values as `content`. An `accept` without `content` is sent as it is, so an app that ignores `contentSchema` accepts the form empty. A `response` still works.
- The description of Grok's Mode option says a plan approval arrives as an approval. It used to say Hyper declines it, which it doesn't.
- Antigravity follows a home folder or `~/.gemini` folder that is a link. In 0.2.0 such a setup made `status()` and the model catalogue fail and left an empty conversation each time, and its usage history was skipped.
- An Antigravity form is a `question` only when it comes from Antigravity's own question tool. Any other form is an approval of kind `other`.

## 0.2.0

### Migrating from 0.1.x

Update Hyperdrive and any Keeper package you install explicitly to 0.2.0. For normal installs, Hyperdrive pins and installs the matching Keeper automatically. Existing session data needs no manual migration.

- Update call sites to pass `provider` in place of `providerId`, `prompt` in place of `text` for `startSession()`, `send()` and `ask()`, and `role` in place of the old message `kind`. Update message readers and capability checks too.
- Update provider imports and factories: move provider-author helpers to `@on-mission/hyperdrive/provider`, move provider status, limit and update helpers to `@on-mission/hyperdrive/providers`, and pass `clientName` to each built-in factory.
- Use `send()` for a turn that should become part of the conversation. Use `ask()` for a side question and read the answer from its `text` field.
- Pass a `report` callback to `createSessionManager()` if you relied on diagnostics written to stderr.
- Update `summarize()` calls to use `above` or `below` and a string `prompt`. Set `writeTranscriptFile: true` if you rely on its transcript file.

### Breaking changes to names

- `startSession()`, `send()` and `ask()` take `prompt` instead of `text`.
- Every call that took `providerId` takes `provider`.
- A message's role is `role` everywhere: on `send()` and `startSession()` (was `kind`), on `message.user` and `message.queued` entries (was `kind`), on conversation messages (was `messageKind`), and on the prompts a provider receives (was `kind`). `support.messageKinds` is `support.messageRoles`, and `support.images.kinds` is `support.images.roles`.
- `summarize()` takes the turn or message as `above` or `below`, as `summarizeRange()` and `readTurns()` do (was `direction: 'up' | 'down'` with `at`). `below` includes the named turn. The `direction` of a `summarize()` result, a `session.compacted` entry and the slice a summarizer function gets is `'above'` or `'below'`.
- `commandId` is optional on `stop()`, `releaseQueue()` and `answerApproval()`, as on every other call that takes one.

### Changes to exports and types

- A new entry point, `@on-mission/hyperdrive/provider`, holds what a provider author needs: the contract types, the record types and helpers such as `stdio`, `sourceKey`, `decodeJsonLines`, `ToolSocket`, `TurnFailure` and `PlanId`. They are no longer in the root entry. `ProviderSetup` there is the contract's; the shape its `read()` returns is `SetupInfo`.
- `readProviderStatus`, `readProviderLimits` and `checkForUpdate` moved to `@on-mission/hyperdrive/providers`.
- The root entry now exports the types of every manager call's input and result.
- Hyper's internal helpers are no longer exported: `Handoff`, `TurnIndex`, `createId`, `applyProjection`, `emptyProjection`, `windowUsedPercent`, `summarizeUsage`, `hostValue`, `hostOperatingSystem`, `toolSubjectMaxLength`, `hasUnreadableApprovalText`, `hasUnreadableApprovalCommand`, `approvalCancelChoiceId`, `defaultHostToolMessages`, `planKinds`, `sessionStoreVersion`, and the zod schemas for catalogues, images and MCP servers.
- Each built-in provider has one factory: `createCodexProvider`, `createClaudeProvider`, `createCursor` and `createAntigravityProvider` are gone. Every factory requires `clientName`, the name your app gives the vendor.
- A switch, restore or summary whose handoff is out of date is refused with `refusal: 'stale-handoff'`.
- A `plan` entry saved before plans had a `role` is given one when it is read.

### Breaking changes to behavior

- A catalogue model has no `recommended` flag: which model to suggest is your app's choice. `defaultModelId` and `vendorDefault` still say which model the vendor starts with. Claude's `defaultModelId` is absent when Claude names no default; it used to fall back to Opus.
- A model's `description` is the vendor's text as given. It used to be cut to one line, and Antigravity's was dropped when it held a control character.
- `install()` runs the vendor's installer with your process's whole environment. It used to pass a fixed list of variables, and refused to run when a proxy variable held a password.
- A provider may offer a sign-in that takes a secret, such as an API key. The input goes to the provider as given.
- `handoff()`, `restoreTo()` and `summarize()` hand over every turn whole. They used to cut messages at 1,500 characters and answers at 3,000, and to leave out turns past 60. `formatHandoff()` shortens only by the `limits` you give it.
- A summary request asks only for a summary. It used to ask for four fixed headings, and `summarizeRange()` for at most 300 words. `words` still asks for a length.
- `summarize()` takes `prompt` as a string, like `summarizeRange()` (was `{ system, template }`), and sends `instructions` along with it. Both used to drop part of what you gave when a prompt was set.
- `summarize()` saves a transcript file only with `writeTranscriptFile: true`.
- `hostTools.messages` is `{ thrown?, timeout? }`. The other overrides were never sent. The `HostToolCutoff` type is gone.
- Values Hyper never produced are gone from the types: `buffer-full` as a reason a subscriber was dropped, and `timeout` as a reason `install()` failed.
- A call the running agent can't do until it is restarted, such as listing commands an older agent never announced, is refused with `refusal: 'restart-required'` and kind `invalid-request`. So is a `changeSelection()` that needs a restart while the session is busy. The kind was `other`, with the reason only in `cause`.
- When Claude lists one model in several rows, its first row describes the model. Hyper used to choose the row by its own ranking of aliases.
- An Antigravity model started without an `effort` uses the variant agy is currently on, or else the first one agy lists. It used to prefer `medium`. The first one listed is where Hyper starts, not a default agy names: only the model agy is on is marked `vendorDefault`. Pass `effort` for a particular level.
- `summarize()` with another provider as `summarizer` and no `model` is refused when that provider names no default model. It used to take the first model listed.
- `ask()` is a side question. It is asked in a temporary copy of the conversation and leaves the conversation unchanged; it used to add an ordinary turn. It returns `{ text, usage? }` (was a string) and takes a `signal`. To add a turn, use `send()`.
- `ask()` and `summarize()` don't start a stopped agent, and `forkSession()` doesn't on Codex and Antigravity. `summarize()` and `forkSession()` used to start it first.
- The temporary sessions behind `ask()` and summaries are not in `listSessions()`, their host-tool calls carry the session they work for with `turnId: null`, and one left by a crash is deleted at the next open. A copy the harness fails to delete is reported and tried again at each open.
- Hyper never prints to your process's stdout or stderr. Problems no call returns go to the `report` function you give `createSessionManager()`, and nowhere without one. `serveSessionManager(hyper, { report })` takes one too. A provider gets it through `configure({ nodeBinary, report })`.

### Other changes

- Use sequence positions from reads or subscriptions to resume after a checkpoint. Subscribe with `after: 'end'` to receive new entries without replay.
- Typed entry windows use a packed position index and bounded replay. A page can return fewer entries than requested and still have older matches. During replacement the packed and legacy indexes can temporarily coexist in the root SQLite file. The file keeps its peak size after legacy rows are retired and SQLite reuses the freed space.

- `handoff()`, `planSwitch()`, `switchSession()`, `summarize()` and `summarizeRange()` no longer block your process while they read, index and write out a long conversation: the work is done in short slices, as `restoreTo()` and `ask()` do it. The text is the same.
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
