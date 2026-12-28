import { mcpServerSchema } from '../../events/session-types.js'
import type { JsonValue } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import { AntigravityCatalog } from './catalog.js'
import { AntigravityModelId } from './model-id.js'
import { antigravityProviderId } from './provider-id.js'

/**
 * The start and change settings Antigravity can apply, read from what the
 * session manager gives the provider. Pure. Each value is read in the same
 * place every time, so a start, a resume and a fork send the same things.
 */

/** The settings a session runs with, as Hyper keeps them. */
export type Selection = {
  /** Hyper's model id (the base model, without its effort). */
  model: string
  /** The option values: effort, permission, interaction. */
  settings: Record<string, string | boolean>
}

/** How one session is launched and what it sends agy when it opens. */
export type StartPlan = {
  /** The vendor model id, with the effort it names when there is one. */
  vendorModel: string
  /** The session mode to send after the session opens, or null for none. */
  mode: string | boolean | null
  /** Whether `agy acp` is started with --dangerously-skip-permissions. */
  skipPermissions: boolean
  /** The level the session runs at, after the default of Full access. */
  level: string
  /** The text appended to agy's own system prompt, or null. */
  appendSystemPrompt: string | null
  /** The consumer's MCP servers as ACP sends them: env as name and value pairs. */
  mcpServers: JsonValue[]
}

const envPair = (
  env: Record<string, string>
): { name: string; value: string }[] =>
  Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([name, value]) => ({ name, value }))

/** The consumer's public MCP servers, as ACP stdio servers. */
export const acpServersOf = (publicMcpServers: unknown): JsonValue[] =>
  mcpServerSchema
    .array()
    .parse(publicMcpServers ?? [])
    .map(server => ({
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: envPair(server.env ?? {})
    }))

const unappliable = (id: string, value: unknown): HyperFailure =>
  new HyperFailure(
    'invalid-request',
    `Antigravity can't apply ${id} "${String(value)}" yet.`,
    { provider: antigravityProviderId }
  )

/**
 * Reads a start plan from a selection and the session's other start inputs.
 * Throws for a setting Antigravity cannot apply, before any process starts.
 */
export const startPlanOf = (input: {
  selection: Selection
  appendSystemPrompt: unknown
  publicMcpServers: unknown
}): StartPlan => {
  const { selection } = input
  for (const [key, value] of Object.entries(selection.settings)) {
    if (
      (key === AntigravityCatalog.optionId.permission ||
        key === AntigravityCatalog.optionId.interaction ||
        key === AntigravityModelId.effort.option) &&
      (typeof value === 'string' || typeof value === 'boolean')
    )
      continue
    throw unappliable(key, value)
  }
  const storedLevel = selection.settings[AntigravityCatalog.optionId.permission]
  const level = AntigravityCatalog.permission.level(storedLevel)
  const launch =
    level === null ? null : AntigravityCatalog.permission.launch(level)
  const interaction =
    selection.settings[AntigravityCatalog.optionId.interaction]
  const mode =
    interaction !== undefined && interaction !== 'default'
      ? interaction
      : launch !== null
        ? launch.mode
        : storedLevel !== undefined
          ? storedLevel
          : null
  const effort = selection.settings[AntigravityModelId.effort.option]
  const vendorModel =
    effort !== undefined
      ? `${selection.model}-${String(effort)}`
      : selection.model
  return {
    vendorModel,
    mode,
    skipPermissions: launch?.skipPermissions ?? false,
    level: level ?? String(storedLevel),
    appendSystemPrompt:
      typeof input.appendSystemPrompt === 'string' &&
      input.appendSystemPrompt.length > 0
        ? input.appendSystemPrompt
        : null,
    mcpServers: acpServersOf(input.publicMcpServers)
  }
}

export const modelFromConfig = (options: unknown) => {
  if (!Array.isArray(options)) return undefined
  const value = (id: string) => {
    const item = options.find(option => option?.id === id)
    return typeof item?.currentValue === 'string'
      ? item.currentValue
      : undefined
  }
  const model = value('model')
  if (model === undefined) return undefined
  const effort = value('thought_level')
  return {
    model,
    effort,
    vendorModel: effort === undefined ? model : `${model}-${effort}`
  }
}

/** The session mode a `config_option_update` names, when it names one. */
export const modeFromConfig = (options: unknown): string | undefined => {
  if (!Array.isArray(options)) return undefined
  const mode = options.find(option => option?.id === 'mode')?.currentValue
  return typeof mode === 'string' ? mode : undefined
}

/** The `_meta` agy reads the appended system prompt from, when there is one. */
export const metaOf = (
  plan: StartPlan
): Record<string, JsonValue> | undefined =>
  plan.appendSystemPrompt === null
    ? undefined
    : { antigravity: { systemPrompt: { append: plan.appendSystemPrompt } } }
