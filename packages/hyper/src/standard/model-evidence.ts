const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

const id = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/** Read the model from the harness's turn frames, never the command bytes or projected usage. */
export const harnessModel = (
  provider: string,
  value: unknown
): string | undefined => {
  const frame = object(value)
  const params = object(frame['params'])
  const result = object(frame['result'])
  if (provider === 'claude') {
    const message = object(frame['message'])
    return frame['kind'] === 'message' &&
      message['type'] === 'assistant' &&
      message['parent_tool_use_id'] == null
      ? id(object(message['message'])['model'])
      : undefined
  }
  if (provider === 'codex') {
    if (frame['method'] === 'model/rerouted') return id(params['toModel'])
    if (frame['method'] === 'thread/settings/updated')
      return id(object(params['threadSettings'])['model'])
    if (
      frame['id'] === 'thread' &&
      typeof object(result['thread'])['id'] === 'string'
    )
      return id(result['model']) ?? id(object(result['thread'])['model'])
    return (
      id(object(params['turn'])['model']) ?? id(object(result['turn'])['model'])
    )
  }
  if (provider === 'cursor') {
    const update = object(object(frame['onDelta'])['update'])
    if (frame['kind'] === 'delta' && update['type'] === 'turn-ended')
      return (
        id(update['modelId']) ??
        id(update['model']) ??
        id(object(update['model'])['id'])
      )
    if (frame['kind'] === 'turn-finished')
      return (
        id(result['modelId']) ??
        id(result['model']) ??
        id(object(result['model'])['id'])
      )
    return undefined
  }
  if (provider === 'antigravity') {
    const update = object(params['update'])
    const options = update['configOptions']
    if (
      update['sessionUpdate'] === 'config_option_update' &&
      Array.isArray(options)
    ) {
      const value = (key: string) =>
        id(
          object(options.find(item => object(item)['id'] === key))[
            'currentValue'
          ]
        )
      const model = value('model')
      const effort = value('thought_level')
      if (model !== undefined)
        return effort === undefined ? model : `${model}-${effort}`
    }
  }
  if (provider === 'grok-cli' || provider === 'antigravity') {
    // ACP prompt results carry a stop reason. Session catalogues and writes
    // may name the requested model even when the next turn runs elsewhere.
    if (typeof result['stopReason'] !== 'string') return undefined
    return id(object(result['_meta'])['modelId']) ?? id(result['modelId'])
  }
  return undefined
}
