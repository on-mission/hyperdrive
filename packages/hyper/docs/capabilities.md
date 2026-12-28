# Provider capabilities

Hyper exposes one session API across providers. Each provider's `support`
describes the capabilities Hyper can offer through that harness. Check it at
runtime before offering a capability. A harness version, platform or account
can also affect what a particular session can do.

| Provider | Supported through Hyper | Unsupported or limited | Verification boundary |
| --- | --- | --- | --- |
| Claude Code | Sessions, native approvals and questions, host tools, reported background work, commands and skills, and goal commands. | No native `continueTurn`. Goals do not expose a readable state, pause/resume or a token budget through Hyper. Shell file changes are available only when the harness reports them. | Offline tests check quota parsing and retry notifications. Behavior against an actually exhausted plan remains unverified. |
| Codex | Sessions, native approvals and questions, host tools, developer messages, native continuation, and goal set, pause, resume and clear. | A developer message cannot steer a running turn; Codex accepts it for the next turn. Hyper does not treat message text as a native command. | Quota-end handling is verified offline. Some goal status transitions and steering a turn the harness starts on its own have no current live result. |
| Cursor | Sessions, host tools, model selection, native continuation and supported local SDK settings. | No Hyper goal control or commands from message text. Custom system prompts depend on the harness entitlement. | Permission and approval plumbing has offline coverage. Live SDK approval delivery and some steering paths remain unverified. |
| Grok CLI | Sessions, folder-trust approvals, host tools, commands and skills, reported helpers and work, and goal set/clear. | No native `continueTurn`. Hyper does not offer goal pause, resume or a token budget. | Offline tests check helper and goal projection. Several goal lifetime edges and autonomous steering still need live results. |
| Antigravity | Sessions, approvals and questions, host tools, commands and skills, and supported controls for reported held work. | No Hyper goal control or native `continueTurn`. The harness does not provide compaction events through this interface. | Offline fixtures cover several held-work transitions. Sub-agent and workflow reporting as held work, and quota after a steer, remain unverified live. |

## Provider-specific details

- Codex's reported goal state can identify an autonomous turn as goal work.
  Hyper infers that cause when the harness does not report it directly.
- Antigravity can still ask for approval when a host tool declares
  `permission: 'allow'`. Below Full access the harness does not accept an
  individual tool allow rule from Hyper. Full access skips permission prompts.

An offline result proves how Hyper handles the test input. Signed-in runs
check whether the installed harness actually supplies that input or honors
the requested action. See the [public interface](../../../design/keeper/PUBLIC-INTERFACE.md)
for the operation contracts and the [standard suite guide](../src/standard/README.md)
for the opt-in live checks.
