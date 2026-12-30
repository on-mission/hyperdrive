# Building a provider

Read the [manifesto](../MANIFESTO.md) first. This page is how to apply it when you own one harness.

## The goal

Someone building on Hyper can swap your harness in for Codex or Claude and everything they already wrote keeps working: same calls, same events, same guarantees. Where your harness can't do something, `support` says so and the call fails with a clear error. Nothing is faked.

**Done means the [standard tests](#the-standard-tests) pass live for your provider,** through `createSessionManager`, plus offline replay tests. A green offline suite on its own proves nothing about the harness.

## What you write

Export one plain object that fits `Provider`. The types and helpers for writing one come from `@on-mission/hyperdrive/provider`. A provider in this repository lives in `src/providers/<id>/`. Codex talks directly to a CLI. Claude runs an SDK in a worker. Use the corresponding provider as a reference. The factory and public exports live in `index.ts`. Use `launch.ts` for process setup, `driver.ts` for encoding, `fold.ts` for replay and event mapping, `state.ts` for shared state, `services.ts` for provider services, and `test/` for tests and fixtures.

| Part | Its job |
|---|---|
| `launchSpec` | the exact command, arguments, folder and environment |
| `fold` | read the record in order and say what happened. Pure: no clock, randomness or I/O. The same record always gives the same result. |
| `driver` | turn a command into the harness's bytes |
| `turnEnd` | the small state needed to carry on after old records are trimmed |
| `setup`, `account`, `models`, `usageHistory` | install, sign-in, model list and usage |
| Optional `agent.endRunningWork` | the bytes that ask your agent to end what it is running, and how to read its answer. Hyper stops an agent by ending the command it launched and, on macOS and Linux, that command's process group. Give this if your harness starts work outside that group, such as shell commands in a group of their own: without it they keep running after the agent is gone. Hyper sends the request before every stop of a running agent and waits for the answer or the agent's exit. Hyper sets no time limit; the consumer can end the wait with the `signal` it passed to the call, and the stop follows either way. |
| Optional `close` | release resources owned by your services on close or detach, then let the same provider be used again. |

**The one idea to get right:** when Hyper is replaced, the new process has only the record. It calls `fold.initial`, then `fold.apply` for every entry. `driver.encode` is *not* called again. So `encode` never changes state. Anything the fold will need, such as the command's id, goes into the bytes or a note, and `apply` reads it back. Every event's key comes from the real position of the message it came from. If replaying a recording whole and split at every entry gives the same events, you have this right. Write that test first.

### The harness's own options

A consumer can give each session the harness's native options (`harnessOptions`). To carry them, set `support.harnessOptions` and pass the consumer's entry to the harness as given. Leave it out and Hyper refuses any entry for your provider.

- `protectedKeys` lists the option paths your provider writes itself, such as the folder or the model. Hyper refuses a request that gives one, by name. List only what you write, with the reason beside each path. A path can lie inside an object the consumer otherwise owns: write your own paths over theirs and leave the rest.
- `wholeValueKeys` lists options that hold protected paths and that the harness also takes whole, as one value that is not an object. Claude's `settings` is one: an object of settings, or the path of a settings file. Hyper lets the whole value through. Your provider refuses the start as `invalid-request` only when it has to write one of its protected paths into it. An option not listed here is refused when given whole over a protected path.

## Rules that have already caught us out

Each of these was a real bug on Codex or Claude.

1. **Everything given at the start arrives.** Trace every start field, option and create setting to the bytes the harness gets, on a new start, a resume, a fork and a switch. Consumer instructions are *added* to the harness's own, never in place of them.
2. **Everything the harness says comes out.** Two different things need two different item ids, even if the harness reuses its own id. A repeat of the same thing keeps the same id.
3. **The harness's own words come through.** Never replace an error with one of ours. Say what it means using the shared kinds, and attach the original. Emit every message the harness sends once as `raw`, exactly as received, next to whatever you turn it into.
4. **Never answer for the user.** Every approval and question reaches the consumer, with every choice the harness offered and the original request. One ask is one `question` event holding all its questions; an answer to a question arrives as its own `reply` command carrying a `QuestionReply`, which you turn into the harness's own answer shape, or into the harness's own refusal when it is `{ declined: true }`. Anything you don't recognize is passed on too.
5. **Report settings only once the harness confirms them,** with the values it reports.
6. **"Started" isn't "finished".** A background helper ends when the harness says it ended.
7. **Not ready isn't an error.** If the harness can't take the first message yet, return `{ wait: 'agent-ready' }`.
8. **A slow agent is working.** No timeouts or deadlines. Wait for an answer, an exit or a stop.
9. **A saved conversation belongs to the consumer.** If the harness reports it missing, return that error and keep the saved handle, even if the first message failed. A session with saved messages and no conversation handle cannot be resumed.
10. **Keep the exact types of the harness's ids** when you reply.
11. **Say how a resume went.** After resuming, emit `resume-status`: `confirmed` once the harness has really reopened the conversation, `missing` only when it says the conversation doesn't exist, and otherwise its own error. Hyper waits for this, so saying nothing hangs the session.
A `compaction.started` event must name a turn that has already started, or use `null` when it has no turn. Hyper writes a `quit-turn` marker only for the active turn after it has started, and closes it before admitting another turn.

12. **Don't assume an order the harness doesn't promise.** A notice that something started can arrive before the reply to the request that started it. Match them by what they say, and test both orders.
13. **Continue only on the harness's own path.** Declare `support.continueTurn` as `false` unless your harness can carry on a cut-off turn with no new message. If it can, encode the `continue` command as that request and nothing else: never an empty or made-up message. Mark the turn that follows `startedBy: { kind: 'continue', turnId }` with the `turnId` the command gave you. When the harness has nothing to continue, refuse with kind `invalid-request` and its own code in `vendorCode`: from `encode` when you can tell beforehand, or with `prompt-rejected` and its `failure` when the harness tells you after the write. A refused continue starts no turn.
14. **Goals in the harness's own form.** Declare `support.goals` as `false` unless your harness has a goal the consumer can set. If it has, encode `set-goal`, `pause-goal`, `resume-goal` and `clear-goal` as its own call or typed command, and answer each with `goal-result` once the harness has taken it: the goal it answered with, or `null`, and the turn the request ran as when it is one; or its refusal. Report each goal frame the harness sends as one `goal.updated` or `goal.cleared`, with its goal in `raw`, and only where you declare `state`. Record every turn the harness starts for the goal as `startedBy: { kind: 'vendor' }`. Refuse what you don't declare (`goalPause`, `goalTokenBudget`): a budget is never dropped. If your harness takes a pause or clear for a conversation it has not loaded, list those commands in your agent's `beforeResume`: a call for a stopped agent then arrives as `StartInput.beforeResume`; send it before you resume the conversation, resume after its answer, and answer it with `goal-result`.
15. **Tool changes stay in place.** Apply `setHostTools()` within the same conversation or surface the refusal. An empty session can accept the tool list for its first conversation.
16. **Never print.** Don't write to the process's stdout or stderr. Hyper hands `configure` a `report` function for a problem no call returns: it reaches the consumer's own, and nobody when they gave none.

### A pending handoff, and commands typed as messages

After a switch, restore or summarize, Hyper holds a handoff text that goes with the next prompt.

- **By default Hyper puts it in front of the prompt's text,** with a blank line between. Your driver needs to do nothing, and the handoff is never dropped.
- **Declare `handoffAsItem: true` on your driver to take it as an item of its own.** A `prompt` or `prompt-batch` then carries the handoff as `context` and every message's `text` unchanged. Send `context` as a separate content block or input item in front of the first message. (Without the declaration, a batch has the handoff in front of its first message's text. This changed: a batch used to carry the handoff as `context` for every driver. A provider that reads `context` from a batch and does not declare `handoffAsItem` now finds the handoff in the first message's text instead; to keep receiving it as `context`, declare the flag.) Do this when your harness reads something from the start of the message's text, such as a `/command`: joined in front, the handoff would hide it.
- **If your harness runs its own commands from a message's text,** say so with `support.commandsFromText: true` and give the rule as `startsCommand(text)` on the provider: true when this text, sent alone, would run a command. Hyper then sends such a queued message as a turn of its own and never in one request with other messages. Without the function, queued messages are batched as `queuedPromptFormat` allows. Leave it out when a command works anywhere in the text, as Codex's `$name` does. If the function throws, the message is treated as not a command.

**The one exception:** remove the API-key and base-URL variables from the environment, using the account and backend variable list for your harness.

## The standard tests

They live in `src/standard/`, and every provider runs the same ones. Where `support` says the harness can't do something, the test checks for the clear error instead. Don't weaken a test to fit a harness; if one is wrong for yours, say so.

You also write, for your own harness:
- **replay tests** from small, cleaned recordings: the whole recording, the same one split at every point, and a host replaced partway through
- **event tests** that assert the expected public events from each recorded fixture
- **a settings table**: every start field and option set at once, checked against what the harness receives

## Working rules

- Keep harness-specific changes in your provider folder and its package exports. If you need a shared change, describe the behavior and interface you need to the Hyper maintainers.
- Live tests use tiny prompts on a small model and the user's normal sign-in. Never copy sign-in files.
- A live test never changes the user's settings, saved rules or instructions. For approvals, pick only one-time or this-session choices.
- Never commit raw recordings, account details or machine paths.
- After a live run, check that no agent was left running.

Set `agent.steerMayStaySilent: true` if the harness may accept a steer and never report it again. Stop then doesn't wait for that report once the interrupted turn has ended.
