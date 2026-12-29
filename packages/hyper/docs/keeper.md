# Keeper and session ownership

A Rust Keeper owns each running agent process and its record. It starts the harness with the launch specification the provider supplies. It records the agent’s output, host writes and their outcomes, and durable notes. Provider code turns that ordered record into Hyper events.

The TypeScript host holds one data-folder lock and a lease on each attached Keeper. An attach acquires a later lease and replays the record before publishing live events. An older lease cannot write to the agent after ownership changes. The host stores session history and the position through which it has applied the record.

Past-incarnation stores are immutable while the host is open. Hyper owns any repairs to these stores and invalidates cached views and sequence epochs when it repairs them. Close and reopen the host around any external archive change, including replacing or removing an archive file.

Display reads use saved raw source keys to preserve entry positions. For rows with a valid key layout, those reads leave the vendor BLOB and its chunks unread. Use `read({ raw: true })` to diagnose damage detectable only when decoding those bytes, such as missing or changed chunks.

## Stop, close and detach

- `stop()` interrupts one turn.
- `stopEverything()` stops the agents while the manager keeps the data folder open.
- `close()` stops the agents and releases the data folder.
- `detach()` releases the local manager and leaves the agents running. It is available only on the local manager.

Reopening reconnects to running agents and makes their unanswered questions and approvals available again. Queued messages wait for a send or a queue release. If the agent stopped, the next operation that needs it can resume the vendor conversation. If the harness reports that conversation missing, Hyper keeps the saved handle and returns the harness’s error. Starting another conversation requires a consumer request.

Keeper outlives the consumer process, not the user's sign-in session or the machine. Signing out of Windows ends Keeper and its agent, and restarting the machine ends them on every system, a Windows Update restart included. Reopening then finds the agent stopped, and the next operation that needs it resumes the vendor conversation as above. A turn that was running ends with it.

`setHostTools()` applies the replacement tools in the same conversation or throws. For an empty session, it sets the tools the first conversation will use.

Consumer tools run in the consumer process. If that process goes away while a tool is running, reattach reports the missing answer to the agent. The tool handler is called once.

The [Rust Keeper protocol](../../../keeper/README.md) describes framing, ownership, the record format and the generation command. The [public interface](../../../design/keeper/PUBLIC-INTERFACE.md) describes what a consumer can rely on.

Message-tail checkpoint payloads are staged in chunks before publication. An interrupted build can leave chunks that no published checkpoint references. Reclaiming those chunks from a slot that remains active is follow-up work.
