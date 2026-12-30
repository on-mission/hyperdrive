# Provider support

Hyper gives every harness the same interface, but the harnesses can do different things. These tables show what works with each one. Most gaps come from the harness itself; the footnotes say so when the gap is Hyper's.

- **Supported**: it works. A footnote marks a detail worth knowing.
- **Partial**: part of it works. The footnote says what is missing.
- **Not supported**: Hyper does not offer it for this harness. The footnote says why.

In code, read a provider's `support` before you offer a feature. [Verification](#verification) says what has not been tested against the real harness, and the [public interface](../../../design/keeper/PUBLIC-INTERFACE.md) describes each call.

## Turns

| Provider | Send during a turn (steer) | Queue messages | Stop | Switch model | Continue a cut-off turn | Compact on request |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | Supported | Supported | Supported[^stop] | Supported | Not supported[^claude-continue] | Supported |
| Codex | Supported[^codex-steer] | Supported | Supported | Supported | Supported | Partial[^codex-compact] |
| Cursor | Supported | Supported[^cursor-queue] | Supported | Supported | Supported | Partial[^cursor-compact] |
| Grok CLI | Supported | Supported | Supported | Supported[^grok-model] | Not supported[^no-continue] | Supported |
| Antigravity | Supported | Supported | Supported[^agy-stop] | Supported | Not supported[^no-continue] | Not supported[^agy-compact] |

## Approvals and questions

| Provider | Approvals | Decline with a note | Questions | Typed answers | Folder-trust question |
| --- | --- | --- | --- | --- | --- |
| Claude Code | Supported | Supported | Supported | Supported | Not supported[^no-trust] |
| Codex | Supported | Not supported[^codex-note] | Partial[^codex-questions] | Supported | Not supported[^no-trust] |
| Cursor | Partial[^cursor-approvals] | Supported | Not supported[^cursor-questions] | Not supported[^cursor-questions] | Not supported[^cursor-trust] |
| Grok CLI | Partial[^grok-approvals] | Supported[^grok-note] | Supported | Supported | Supported[^grok-trust] |
| Antigravity | Supported | Not supported[^agy-note] | Partial[^agy-questions] | Supported | Not supported[^agy-trust] |

## Messages and output

| Provider | Images in | Images in tool results | File changes per edit | Diff per turn | List commands and skills | Run them from message text |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | Supported | Supported | Supported[^claude-shell] | Not supported[^no-diff] | Supported | Supported |
| Codex | Supported | Supported[^codex-images] | Supported[^shell] | Supported[^codex-diff] | Supported | Partial[^codex-commands] |
| Cursor | Partial[^image-steer] | Partial[^cursor-images] | Supported[^shell] | Not supported[^no-diff] | Not supported[^cursor-commands] | Not supported[^cursor-commands] |
| Grok CLI | Partial[^image-steer] | Partial[^grok-images] | Supported[^shell] | Not supported[^no-diff] | Supported | Supported |
| Antigravity | Supported | Partial[^agy-images] | Supported[^shell] | Not supported[^no-diff] | Partial[^agy-commands] | Supported |

## Longer work

| Provider | Goals | Turns the harness starts itself | Background and held work | Sub-agents shown separately |
| --- | --- | --- | --- | --- |
| Claude Code | Partial[^claude-goals] | Supported | Partial[^claude-work] | Supported |
| Codex | Supported | Supported | Partial[^codex-work] | Supported |
| Cursor | Not supported[^cursor-goals] | Supported[^cursor-turns] | Not supported[^cursor-work] | Supported |
| Grok CLI | Partial[^grok-goals] | Supported | Partial[^grok-work] | Supported[^grok-helpers] |
| Antigravity | Not supported[^agy-goals] | Supported | Partial[^agy-work] | Not supported[^agy-helpers] |

## Conversations

Restore, summarize and switch provider work everywhere because Hyper can carry the history to a new conversation as text.

| Provider | Resume | Fork | Restore to an earlier message | Summarize | Switch provider |
| --- | --- | --- | --- | --- | --- |
| Claude Code | Supported | Supported | Supported | Supported | Supported |
| Codex | Supported | Supported | Supported | Supported | Supported |
| Cursor | Supported | Not supported[^cursor-fork] | Supported[^text-restore] | Supported | Supported |
| Grok CLI | Supported | Supported | Supported[^grok-restore] | Supported | Supported |
| Antigravity | Supported | Partial[^agy-fork] | Supported[^text-restore] | Supported | Supported |

## Account and usage

Where `planLimits()` returns null, a consumer can still show the tokens used: `read({ sessionId, types: ['usage'], entries: N })` gives a conversation's latest usage entries, and `usageHistory()` covers all the usage the harness saved on this machine. Neither shows how much of a plan is left. When a turn has several usage entries, the latest one replaces the others.

| Provider | Sign-in status | Token usage per turn | Usage history | Plan limits | Reset time when a limit ends a turn |
| --- | --- | --- | --- | --- | --- |
| Claude Code | Supported | Supported | Supported | Supported[^claude-limits] | Supported |
| Codex | Supported | Supported | Supported | Supported[^codex-limits] | Supported[^derived] |
| Cursor | Supported | Supported | Partial[^cursor-history] | Supported | Not supported[^cursor-reset] |
| Grok CLI | Supported[^no-email] | Supported | Supported[^grok-history] | Supported | Not supported[^grok-reset] |
| Antigravity, personal account | Supported[^no-email] | Supported (not verified live)[^agy-usage] | Supported (not verified live) | Supported (not verified live)[^agy-personal-limits] | Supported[^derived] |
| Antigravity, Gemini Enterprise | Supported[^no-email] | Supported[^agy-usage] | Supported | Not supported[^agy-limits] | Supported[^derived] |

## Tools

| Provider | MCP servers | Host tools | Tool pages (MCP Apps) |
| --- | --- | --- | --- |
| Claude Code | Supported[^claude-mcp] | Supported | Supported |
| Codex | Supported | Supported | Supported |
| Cursor | Supported | Supported | Not supported[^cursor-pages] |
| Grok CLI | Supported | Supported[^grok-tools] | Partial[^grok-pages] |
| Antigravity | Partial[^agy-mcp] | Partial[^agy-mcp] [^agy-tools] | Not supported[^agy-pages] |

## Platforms

Hyper publishes Keeper binaries for macOS (arm64, x64), Linux (arm64, x64) and Windows (x64).

| Provider | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Claude Code | Supported | Supported | Supported[^win] |
| Codex | Supported | Supported | Supported[^win] |
| Cursor | Supported | Partial[^glibc] | Supported[^win] |
| Grok CLI | Supported | Partial[^glibc] | Supported[^win] |
| Antigravity | Supported | Partial[^glibc] | Not supported[^agy-win] |

## Versions

The footnotes name a version where the behavior was seen in that version. A newer harness may differ.

| Provider | Supported versions | Version behind these notes |
| --- | --- | --- |
| Claude Code | 2.1.337 or later | 2.1.352, with Agent SDK 0.3.337 |
| Codex | 0.174.0 or later | 0.177.4 |
| Cursor | SDK 1.6.1, installed by Hyper | SDK 1.6.1 |
| Grok CLI | 1.0.104 or later, below 3.0.0 | 1.0.116 |
| Antigravity | 1.5.22 or later | 1.6.4 |

Every provider runs under the person's own sign-in. API keys are not supported yet.

## Verification

An offline test proves how Hyper handles recorded or made-up harness output. A signed-in run checks that the installed harness really sends that output and honors the request. The [standard suite guide](../src/standard/README.md) explains how to run the signed-in checks.

| Provider | Tested offline only | Not verified against the real harness |
| --- | --- | --- |
| Claude Code | Reading plan limits and retry notices | Behavior when a plan is really used up |
| Codex | A turn that ends at a usage limit | Some goal status changes, and steering a turn that Codex starts itself |
| Cursor | Permission levels and approvals | Delivery of approvals from the SDK, and some steering paths |
| Grok CLI | Sub-agent and goal events | Some cases of how long a goal lasts, and steering a turn that Grok starts itself |
| Antigravity | Several held-work changes | Sub-agents and workflows as held work, and a usage limit reached after a steer |

## Provider-specific details

- **Codex goals:** when Codex starts a turn while its goal is active, Hyper records the goal as the cause. Hyper infers this, because Codex does not say why the turn began.
- **Codex system messages:** Codex is the only provider that takes a message with `kind: 'system'`.
- **Cursor system prompts:** Cursor accepts a custom system prompt only on accounts where Cursor has enabled it. Hyper puts `appendSystemPrompt` in front of the conversation's first message instead.
- **Antigravity host tools:** below Full access, Antigravity can still ask for approval when a host tool declares `permission: 'allow'`, because it accepts no rule for a single tool from Hyper. Full access skips permission prompts.

[^codex-steer]: Codex takes a steer only as a user message. A `system` message waits for the next turn.
[^cursor-queue]: Cursor's SDK takes one text per turn, so each queued message gets its own turn. The other providers receive waiting messages together in one turn.
[^stop]: Claude Code ends its background sub-agents and workflows on Stop and leaves background shells running.
[^agy-stop]: Stop also ends all of the session's background work, because `session/cancel` is Antigravity's only control. A process that a shell command put in the background can keep running, and Antigravity does not report it.
[^grok-model]: Grok reads the model when it starts, so Hyper restarts an idle agent on the same conversation.
[^claude-continue]: Claude Code 2.1.352 continues an unanswered turn only in a new process started with a special environment variable, and not after Stop. Hyper does not use that path. Send a message instead.
[^no-continue]: Hyper has no way to ask this harness to continue without a new message. Send a message instead.
[^codex-compact]: Codex takes no instructions for the summary. Hyper refuses the request while a turn runs, because Codex 0.177.4 would interrupt that turn.
[^cursor-compact]: The SDK's `summarize()` takes no instructions, and refuses while a turn runs.
[^agy-compact]: Antigravity 1.6.4 compacts when sent `/compact` as a message, but reports no compaction event, so `compact()` is not offered.
[^cursor-approvals]: Cursor runs at Full access or Accept edits only, and does not ask before routine edits inside the workspace. Accept edits needs SDK 1.6.1. Offline tests cover the approvals; their delivery from the live SDK is unverified.
[^grok-approvals]: Grok 1.0.116 does not ask before running MCP tools unless the person has a rule for them. Its Accept edits level works only in its daemon, which Hyper does not use.
[^codex-note]: Codex's approval answer has no field for a note.
[^grok-note]: Works with Grok's one-time reject, through an undocumented field seen in Grok 1.0.116.
[^agy-note]: Antigravity 1.6.4 ignores a note sent with a rejection.
[^codex-questions]: A question takes one option, not several.
[^cursor-questions]: Cursor's SDK gives Hyper no questions to pass on.
[^agy-questions]: Antigravity sends no descriptions for the options.
[^no-trust]: Hyper receives no folder-trust question from this harness.
[^cursor-trust]: Cursor's SDK (1.6.1) loads a folder's hooks and MCP servers without asking.
[^grok-trust]: Grok 1.0.116 asks while the session opens and does not wait for the answer. A yes takes full effect in the next Grok process.
[^agy-trust]: Antigravity has no folder trust. Version 1.6.4 applies a new folder's rules and skills at once.
[^image-steer]: Images cannot join a running turn. A message with images waits for the next one.
[^codex-images]: An image that Codex views arrives as a path, without its bytes.
[^cursor-images]: MCP and host tool images arrive in full. Generated images arrive as a path, and reading an image file reports no image (SDK 1.6.1).
[^grok-images]: Grok 1.0.116 gives its model a tool's image as text, so the model does not see the picture. Generated images arrive as a path.
[^agy-images]: Host tool images arrive in full. Images from other MCP servers arrive as a path, and Antigravity's own file reads report no image (1.6.4).
[^claude-shell]: Files changed by a shell command are included only in a git repository, and only when `bashEditDiffEnabled` is on in the person's Claude settings.
[^shell]: Covers the harness's own edit tools. Files changed by a shell command are not reported.
[^no-diff]: The harness sends no diff for the whole turn. Each edit still carries its own changes.
[^codex-diff]: Covers edits made with Codex's patch tool, not changes made by shell commands.
[^cursor-commands]: Cursor's SDK cannot list commands or skills, and a `/name` reaches the model as plain text.
[^agy-commands]: Antigravity announces its commands inside a session, so there is no list before a session exists.
[^codex-commands]: Codex runs a skill from `$name` in a message. A `/name` reaches the model as plain text, and `support.commandsFromText` is `false`.
[^claude-goals]: Set and clear only. Claude Code 2.1.352 reports no goal state and has no pause or token budget.
[^cursor-goals]: Cursor's SDK has no call to set, read or clear a goal.
[^grok-goals]: Set, clear and state. Pause, resume and token budgets exist in Grok but have not been verified, so Hyper does not offer them.
[^agy-goals]: Antigravity has a `/goal` command, but its behavior over the protocol Hyper uses has not been verified.
[^claude-work]: Reports background tasks and schedules, reads task output and cancels tasks. Claude Code cannot list them on request or cancel a schedule.
[^codex-work]: Lists and cancels background terminals and Codex's own queued messages. Codex has no separate call to read a terminal's output.
[^cursor-turns]: Only to continue a goal, inside a run that the consumer started. Cursor never starts a turn from idle.
[^cursor-work]: Cursor's SDK hides background shells and has no call to list or stop them.
[^grok-work]: Reports, cancels and reads background tasks, and cancels schedules. Grok cannot list schedules on request, and has no way to cancel everything at once.
[^agy-work]: Reports background commands and schedules that outlive their turn. Antigravity can only cancel everything at once, and gives no output until a task ends.
[^grok-helpers]: Grok does not say when a sub-agent made an MCP tool call, so that call appears without its sub-agent.
[^agy-helpers]: Hyper emits no separate sub-agent events for Antigravity. How it reports sub-agents that outlive a turn has not been verified.
[^cursor-fork]: Cursor's SDK has no call to fork an agent.
[^agy-fork]: Antigravity forks only from the latest point, not from an earlier turn.
[^text-restore]: The harness cannot fork from an earlier turn, so the kept history is carried to a new conversation as text.
[^grok-restore]: Grok can fork from a turn only when it reported that turn's number (1.0.116). Otherwise the kept history is carried over as text.
[^no-email]: `status()` says whether someone is signed in, but not the account's email.
[^cursor-history]: Covers local Cursor SDK runs only. Usage from the Cursor editor, its CLI and cloud agents is not in the files the SDK keeps. Those files hold no costs, so `costUsd` is null.
[^grok-history]: Usage from a sub-agent that outlives its parent's turn is usually added to the parent's next turn. It is missing only when no later turn follows.
[^claude-limits]: Returns nothing when Claude reports no plan limits for the account.
[^codex-limits]: Needs a ChatGPT sign-in.
[^agy-personal-limits]: Read through `agy usage --json`.
[^agy-limits]: `planLimits()` returns null. Google keeps the quota call behind its own flag for these accounts. Its [plans page](https://antigravity.google/docs/plans?app=cli) says quota bars are hidden for them, and that administrators see usage in the Gemini Admin Console or Cloud Billing.
[^agy-usage]: Antigravity sends no token counts for turns it starts itself, such as a scheduled wake-up, so those turns have no `usage` entry. Turns that end on Antigravity's quota message also carry no token counts in the recorded frames.
[^derived]: Hyper reads the time from the harness's message, which gives a clock time (Codex) or a duration (Antigravity).
[^cursor-reset]: Cursor's message gives a date without a time. `planLimits()` has the end of the billing cycle.
[^grok-reset]: Grok's error gives no time. `planLimits()` has the end of the billing period.
[^claude-mcp]: At each process start, Claude's system init reports every MCP server. Hyper passes that array on unchanged as one notice with no kind: `message` and `vendorKind` are `system/init`, and `mcpServers` is the full list, including an item whose `name` or `status` is missing or null. An empty list is a report with no servers. The newest notice replaces the earlier list. A server that failed or needs a sign-in is still also an error.
[^agy-mcp]: On Gemini Enterprise, MCP servers (and so Hyper's host tools) work only where the organization's allow-list permits them; otherwise agy starts the session without them and gives no error.
[^grok-tools]: Grok 1.0.116 runs host tools without asking, unless the person has a rule for them.
[^agy-tools]: `permission: 'allow'` takes effect only at Full access (1.6.4).
[^cursor-pages]: Cursor's SDK passes MCP results on as text and images only.
[^grok-pages]: Pages work, but `callTool()` answers with text only.
[^agy-pages]: Antigravity has no call to read a server's resource or call its tool.
[^glibc]: glibc distributions only. The vendor does not support musl, which Alpine uses.
[^win]: On x64. Hyper publishes no Keeper binary for Windows on arm64.
[^agy-win]: Antigravity ships for Windows, but Hyper has not qualified it there. `status()` returns `unsupported-host`.
