import type { HarnessOptions } from '../events/json.js'
import type { SessionSettings } from '../events/values.js'
import type { ResolvedSelection } from '../providers/catalogue.js'

type HyperFields = {
  harnessOptions?: HarnessOptions
  folder: string
  appendSystemPrompt?: unknown
  systemPrompt?: unknown
  publicMcpServers: unknown
  mcpServers: unknown
  vendorTools: unknown
}

/** Builds a session's saved settings: the provider's selection, then Hyper's own fields, which always win. */
export const sessionSettings = (input: {
  selection: ResolvedSelection
  hyper: HyperFields
}): SessionSettings => {
  const { appendSystemPrompt, systemPrompt, ...hyper } = input.hyper
  const settings = { ...input.selection.settings }
  Reflect.deleteProperty(settings, 'appendSystemPrompt')
  Reflect.deleteProperty(settings, 'systemPrompt')
  const prompt = systemPrompt === undefined ? appendSystemPrompt : systemPrompt
  return {
    ...settings,
    settings: input.selection.settings,
    model: input.selection.model,
    ...hyper,
    ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
    ...(prompt === undefined ? {} : { systemPrompt: prompt })
  }
}
