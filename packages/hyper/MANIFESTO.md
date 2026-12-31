# The Hyper manifesto

Read this before you change anything in Hyper. If your work doesn't fit it, the work is wrong, however clever or careful it is.

The quotes are Ray's own words. When the text around a quote is unclear, the quote wins.

## What Hyper is

> Hyper is purely just supposed to be a library to control harnesses, not to govern them, not to secure them, not to manage their tools. It's only to start agents, control them, manage their processes, pass on any args, and pass every piece of data verbatim, although structurally unified, to the consumer.

A harness is a program that runs an AI agent, such as Codex or Claude Code. Every harness speaks its own language. Hyper gives them all one structure, so someone can build on many of them as easily as on one.

> Hyper is meant to be a public package, useful to any consumer, not opinionated about our desktop application but only opinionated about:
> - the good and correct driving and control of harnesses
> - surfacing rich accurate data about the harness providers, their state, their conversations, their capabilities to the consumer in a unified way

## What Hyper does

- **Starts agents** on any harness that has a provider.
- **Controls them:** send a message, stop, answer, approve, change the model.
- **Manages their processes,** so agents keep running while the code around them is replaced. Detaching should "essentially just background the agent, let it keep running, doing whatever it wants."
- **Carries conversations:** resume, restore, fork, summarize, ask a side question, switch provider. "Those are our core features of Hyper that make Hyper Hyper."
- **Passes everything in.** What the consumer gives us goes to the harness.
- **Passes everything out.** What the harness gives us goes to the consumer, word for word, in one common structure.
- **Explains errors.** Each provider reads its own harness's errors and says what they mean, with the original always attached.

## We pass on the real thing

> Never ever redact or try to secure anything ever. Never ever ever never. We absolutely cannot be a middleman if we are tampering with what an agent gave us and not providing the real thing to the consumer.

We don't redact, mask, rewrite, trim, drop, block or flag anything that passes through. Not secrets, not links, not huge files. The moment we change what an agent said, even once and even for a good reason, nobody building on Hyper can know what's real. The one place Hyper shortens by default is the text it writes itself to hand a conversation to a new model (see [The active conversation](#the-active-conversation)); what the harness said is still stored and readable, whole.

## Security is not our job

> The harness is responsible for everything, it owns the security, we are only here to pass things through.

**Making changes, adding complexity or restricting the harness for the sake of securing something is bad and wrong.** It isn't extra care. It's damage.

- The harness already decides what an agent may do, what needs approval and how it's sandboxed. A second opinion from us can only get in its way or disagree with it.
- Security code in the middle makes Hyper harder to use, harder to trust and easier to break, and it protects nobody.
- So there's no scanning, sanitizing, redacting, permission rules of our own, special handling of keys, or blocking of "dangerous" content.
- If the harness asks for approval, we pass the question to the consumer and pass the answer back. That's all.

> I do not want to try to choose "security" to make it harder on ourselves.

If the reason for a change is "it's more secure", don't make it. Don't propose it in a review either.

## The one exception: the environment a harness starts in

Hyper removes certain variables from the environment before it starts a harness, such as API keys and server addresses that would send it to a different account or backend.

> It's one of the extremely few exceptions. If we don't do that we can't guarantee anything will work correctly at all.

This is about making the harness work, not about security: it has to run under the person's own sign-in, against the service its provider was built for. Each provider keeps its own list. Don't remove it, and don't use it as a reason to filter anything else.

## Let the harness do it

> Just pass on whatever we got and let the harness throw the error if it's too large. That way we don't risk an error where a model supports X context limit but our logic thinks it supports Y and now we have a bug. Better to build provider modules that can read all their providers' errors and interpret them and then reduce our logic when passing data through to the harness.

The harness knows its own rules. Every rule we copy is one we can get wrong.

**The same goes for limits:**

> There should be no limits yet almost anywhere, I don't think we know where they belong yet.

That includes limits on messages, sizes, time, and above all a consumer's own tools. An agent that takes a long time is working, not broken.

## Keeper does one job

**The job: hold on to one running agent, and make sure nothing it says is lost, no matter what happens to the code above it.**

> It only has one single job, which is to be a sidecar process and make sure that we can always access its output even later.

A harness normally lives and dies with the program that started it. Close that program, and the agent stops in the middle of its work. Anything it was saying at the time is gone. Keeper is the small program that stands in between, one beside each agent, so that the agent belongs to Keeper and not to us. The app can quit, crash or be updated, and the agent never notices.

The whole job is five things:

1. **Start it.** Run the one command it's given, exactly as given, and hold the agent's connections open for as long as the agent lives.
2. **Write down everything.** Save every byte the agent says, and every byte sent to it, in order, on disk.
3. **Hand it over.** Give that record to Hyper whenever Hyper asks, live or from any point it hasn't let go of yet. If nobody is listening, keep writing it down.
4. **Pass our input along.** Deliver what Hyper sends, once, and say truthfully whether it was written.
5. **Let go only when told.** Drop part of the record once Hyper confirms it has it. Stop the agent only when Hyper asks.

Think of a tape recorder that also holds the phone line open. It doesn't need to understand the call. It needs to never hang up and never miss a word.

What the words mean is Hyper's work. Turns, messages, tools, approvals, errors, models and providers all live above Keeper, where they can be fixed and improved while agents keep working.

> We need to be extremely thoughtful about how we edit the Keeper. It is the deepest, most sensitive part of our stack, and it requires us to kill our agents when we send updates to it. It needs to be unopinionated about almost everything and do only one single job extremely well. We need to always keep that in mind when editing it.

**Everything above Keeper can be replaced while agents work. Keeper can't.** An agent has to be stopped and started again to get a new one, and until then old and new Keepers run side by side. So every change to Keeper spends the very thing Keeper exists to protect.

- **It knows nothing.** Not which harness it holds, what a message means, or what a turn, a tool or an approval is. It carries bytes.
- **It decides nothing.** No permissions, no policies, no judging what's worth keeping, no stopping agents that look idle. Those belong to the harness, to Hyper or to the consumer.
- **The answer is almost always outside Keeper.** If Hyper or a provider can solve it, that's where it goes, even when a change to Keeper would be shorter.
- **A change to Keeper never rides along with other work.** It gets its own proposal, its own approval and its own review, and it has to work beside every Keeper that's already running.

Before you touch it, ask: **without this change, does Keeper fail to hold the agent or lose something it said?** If not, the change belongs somewhere else.

A good year for Keeper is one where nobody needed to touch it.

## Providers

> A provider should be a thing (probably a module, maybe a plugin, could call it anything) that meets an interface and giving one that fits it should work fine, even if it's made up or some AI harness provider we've never heard of.

> I don't want hyper to validate the providers. [...] In any given call, if hyper is asked to do something and it can't because the provider is bad or missing we throw.

Built-in providers get nothing that a stranger's provider can't have.

## A conversation is a log

> Everything should treat a conversation like a log file. That's to say that you might have a 10 GB log file. You would never attempt to read it. You always go look at the tail [...] and only look back at events for as long as they're interesting to you.

> Hyper is going to go out into the wild and work on conversations that are larger, longer than ours. It absolutely can never say, "Oh I'm just going to read the entire conversation into memory and do some operation and serve it back."

- **Nothing reads a whole conversation to answer a request.** Opens, pages, catch-ups, positions, sends, start-up, search, summaries and restores start at the newest end, or at an index or checkpoint, and walk back only as far as they need, in bounded steps that let other work run.
- **Finding something deep in history needs an index that goes straight there.** No index means build one, not scan.
- **Work that must touch everything** (a migration, a backfill) runs in the background, in bounded steps, resumes where it stopped, and no read or send ever waits for it.
- **"It works on our conversations" proves nothing.** Ours are already over 10 GB; others will be bigger.

**Review check:** for every change that reads, replays, decodes or indexes history, state how its cost grows with the conversation's size. If any request path grows with the whole history rather than with what it returns, the change is wrong.

## The active conversation

**Hyper stores everything and changes nothing.** Work that needs what the agent knows uses the active conversation: what the harness still has in context since its last confirmed compaction. Reads start at the newest end and can always go back through everything, with the same calls. Hyper always says where the active conversation starts, never guesses it, and never hides or drops what came before.

- **The boundary is a fact, not a guess.** It is the latest compaction the harness confirmed on the main conversation, starting at the turn it happened in. A switch, restore or summarize doesn't set a boundary, because the new conversation was handed the earlier turns; it recalculates which compaction still applies. A harness that gives no signal has no boundary: the whole conversation is active.
- **A handoff carries the active conversation.** It is the one place Hyper shortens by default: the active turns, with long messages and answers trimmed and the middle turns left out, plus the harness's own summary when it gave one. A consumer can pass its own limits or ask for all of it. A new model needs what the agent was working with, not everything that ever happened.

## What else Hyper will never do

- **Never start work nobody asked for.** "Starting hyper (or re-attaching) should absolutely not trigger the agents to do work."
- **Never stop an agent nobody asked to stop.** No idle timeouts, and no cleaning up agents that look forgotten.
- **Never lose a message or send it twice.**
- **Never make the app's decisions.** We offer abilities and report facts. There are no particular apps in here. "We're worried about a strong hyper library and its key capabilities."
- **Never build app features on top of conversations,** such as search. What a feature covers depends on what the app shows, and that's the app's call. Hyper gives the consumer fast, bounded reads and positions, so it can build its own.

## Before you add anything

> What we care about is product, which for a public library is capability: can the user do a thing they would want to with the library and is that thing reasonable and absolutely required.

That's three questions, and you need a yes to all of them:

1. **Would someone building on Hyper want to do this?**
2. **Is it reasonable?**
3. **Is it absolutely required?** Name what they couldn't do without it.

Then go for "the absolute simplest and most dependable (hard to break) solution":

- **Can the harness do it, or say it, instead?** Let it.
- **Can the consumer decide it instead?** Let them.
- **Can you get there by removing something?** Do that first.

## Warning signs

We wrote this down because it kept happening:

> So many times now the team has overcomplicated things: adding limits that aren't helpful, trying to "secure" things that only complicate and degrade the package.

If you catch yourself writing one of these, stop and read this page again.

| You're about to write | Instead |
|---|---|
| "For security, we should…" | Don't. The harness owns security. |
| "To be safe, limit this to…" | No limit. |
| "If it takes longer than…" | Wait for what actually happens: an answer, an exit, or a stop. |
| "Remove anything that looks like…" | Pass it on. |
| "Cut it down so it fits…" | Pass it all on. If it's too big, the harness will say so. |
| "Check it's valid before…" | Try it, and throw if it can't be done. |
| "The app will probably want…" | Report the facts and let the app decide. |
| "In the rare case that…" | Make the normal case work first. |
| "Replay the history to find…" | Start at the newest end, or use an index. |
| "It's fast on our test data…" | Say how it grows with a conversation 100 times larger. |
| "Add an option for…" | Find the one behavior that's right. |
| "It's a small change to Keeper…" | Solve it outside Keeper. If you truly can't, stop and propose it on its own. |

When you're unsure, choose whatever leaves Hyper smaller and the consumer better informed.
