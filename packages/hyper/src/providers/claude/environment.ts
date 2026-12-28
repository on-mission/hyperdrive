import { homedir } from 'node:os'
import { join } from 'node:path'
import { omit } from 'radash'
import {
  processEnvironment,
  windowsEnvironmentKeys
} from '../../platform/index.js'

// The variable that names Claude Code's home.
const homeVariable = 'CLAUDE_CONFIG_DIR'

/** The home the caller or the user named: explicit, then the variable. */
const namedHome = (
  env: Readonly<Record<string, string>>,
  home: string | undefined
): string | undefined => {
  if (home !== undefined) return home
  const configured = env[homeVariable]?.trim()
  return configured === undefined || configured === '' ? undefined : configured
}

const stripped = new Set<string>([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  // Drops the `mcp__<set>__` prefix from the app's tools, so Hyper would not
  // know a call to one of them.
  'CLAUDE_AGENT_SDK_MCP_NO_PREFIX',
  'ELECTRON_RUN_AS_NODE'
])

// Subscription sign-in only. These select an API key or another backend
// (SDK 0.3.337's provider switch list, plus the key and base-URL names).
const billingEnv = new Set<string>([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'ANTHROPIC_BEDROCK_REGION_PREFIX',
  'ANTHROPIC_BEDROCK_SERVICE_TIER',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_AWS_WORKSPACE_ID',
  'ANTHROPIC_GOOGLE_CLOUD_PROJECT',
  'ANTHROPIC_GOOGLE_CLOUD_LOCATION',
  'ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID',
  'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION',
  'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_HFI_BEARER_TOKEN',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
  'CLOUD_ML_REGION'
])

const droppedChildVars = new Set<string>([
  'CLAUDE_CODE_RESUME_INTERRUPTED_TURN',
  'CLAUDE_CODE_RESUME_REASON'
])

/** Names deliberately removed before a Claude child starts. */
export const claudeRemovedEnvironmentNames = [
  ...stripped,
  ...billingEnv,
  ...droppedChildVars
]

// A restarted turn is failed and closed. Claude must not re-run it.
const childEnv = (env: Record<string, string>): Record<string, string> =>
  omit(env, [...droppedChildVars, ...billingEnv])

/** The environment the Claude child process sees. */
export const ClaudeEnvironment = {
  /** This process's environment, cleaned for a Claude child. */
  base: (input: {
    clientName: string
    home?: string
  }): Record<string, string> => {
    const env = processEnvironment()
    // Only a named home is passed on: Claude reads its settings file from
    // another place once the variable is set, even to the default.
    const home = namedHome(env, input.home)
    return {
      ...omit(env, [...stripped, ...billingEnv]),
      CLAUDE_CODE_ENTRYPOINT: input.clientName,
      CLAUDE_AGENT_SDK_CLIENT_APP: input.clientName,
      ...(home === undefined ? {} : { [homeVariable]: home })
    }
  },
  /**
   * The folder Claude Code keeps its files in: the caller's home, else
   * `CLAUDE_CONFIG_DIR` from the environment Claude runs with, else
   * `~/.claude`.
   */
  home: (input: { home?: string }): string =>
    namedHome(processEnvironment(), input.home) ?? join(homedir(), '.claude'),
  /** The environment for one session, from `base`. */
  forSession: (base: Record<string, string>): Record<string, string> => ({
    // Claude is ready only once the user's MCP servers have connected or
    // failed, for at most five seconds. Otherwise the first message could go
    // out before their tools are there. The user's own value wins.
    MCP_CONNECTION_NONBLOCKING: '0',
    ...childEnv(base)
  }),
  /** Whether the user turned Claude's background tasks off. */
  backgroundOff: (env: Record<string, string>): boolean =>
    // How Claude reads its own yes-or-no variables.
    ['1', 'true', 'yes', 'on'].includes(
      (env['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'] ?? '').trim().toLowerCase()
    ),
  /** The environment for the spawned process, given the SDK's spawn env. */
  forSpawn: (
    optionsEnv: Record<string, string | undefined>,
    sessionEnv: Record<string, string>
  ): Record<string, string> => {
    const provided = windowsEnvironmentKeys(optionsEnv)
    const env = Object.hasOwn(provided, 'PATH')
      ? provided
      : { ...sessionEnv, ...provided }
    return childEnv(env)
  }
}
