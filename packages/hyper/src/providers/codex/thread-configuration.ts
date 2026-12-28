import {
  mcpServerSchema,
  vendorToolsSchema
} from '../../events/session-types.js'
import { harnessOptionsFor } from '../harness-options.js'
import type { State } from './state.js'

// Codex has no unlimited tool-call timeout; a year means no limit of Hyper's in practice.
const toolCallTimeoutSeconds = 31_536_000

/** Build the config fields shared by thread start, resume and fork. */
export const codexConfig = (state: State) => ({
  ...harnessOptionsFor(state.settings, 'codex'),
  ...((state.settings['config'] ?? {}) as object),
  ...(state.settings['effort'] !== undefined
    ? { model_reasoning_effort: state.settings['effort'] }
    : {})
})

/** Build the configuration used when starting or resuming a thread. */
export const threadConfiguration = (
  state: State,
  liveTools = state.liveTools
) => {
  const vendorTools = vendorToolsSchema.parse(
    state.settings['vendorTools'] ?? {}
  )
  const mcp = mcpServerSchema
    .array()
    .parse(state.settings['publicMcpServers'] ?? [])
  const socketServer = state.socketServer[0]
  const allowed = state.declaredTools.tools.filter(
    tool => tool.permission === 'allow'
  )
  if (socketServer && mcp.some(server => server.name === socketServer.name))
    throw new Error(
      `An MCP server can't have the host tools' name, ${socketServer.name}.`
    )
  return {
    cwd: state.settings['folder'],
    model: state.settings['model'],
    approvalPolicy: state.settings['approvalPolicy'],
    sandbox: state.settings['sandbox'],
    config: {
      // Hyper turns the live-tools feature on, so Codex's warning about it is
      // Hyper's own; a consumer's own value for the switch still wins.
      ...(liveTools ? { suppress_unstable_features_warning: true } : {}),
      ...codexConfig(state),
      ...(liveTools ? { 'features.mcp_tool_list_changed': true } : {}),
      ...(vendorTools.helpers === 'off'
        ? {
            'agents.enabled': false,
            'features.multi_agent': false,
            'features.multi_agent_v2': false
          }
        : {}),
      ...(vendorTools.memory === 'off'
        ? {
            'features.memories': false,
            'memories.use_memories': false,
            'memories.generate_memories': false
          }
        : {}),
      ...(vendorTools.questions === 'off'
        ? { 'tools.experimental_request_user_input.enabled': false }
        : {}),
      ...Object.fromEntries(
        mcp.map(({ name, command, args, env }) => [
          `mcp_servers.${name}`,
          { command, args, ...(env === null ? {} : { env }) }
        ])
      ),
      ...(socketServer === undefined
        ? {}
        : {
            [`mcp_servers.${socketServer.name}`]: {
              command: socketServer.command,
              args: socketServer.args,
              env: Object.fromEntries(
                socketServer.env.map(({ name, value }) => [name, value])
              ),
              // A tool the consumer declared `permission: 'allow'` gets Codex's
              // own per-tool approval mode; the rest keep Codex's default.
              ...(allowed.length === 0
                ? {}
                : {
                    tools: Object.fromEntries(
                      allowed.map(tool => [
                        tool.name,
                        { approval_mode: 'approve' }
                      ])
                    )
                  }),
              supports_parallel_tool_calls: true,
              tool_timeout_sec: toolCallTimeoutSeconds
            }
          })
    },
    ...(state.settings['serviceTier'] !== undefined
      ? { serviceTier: state.settings['serviceTier'] }
      : {}),
    ...(typeof state.settings['appendSystemPrompt'] === 'string' &&
    state.settings['appendSystemPrompt'].length > 0
      ? { developerInstructions: state.settings['appendSystemPrompt'] }
      : {})
  }
}
