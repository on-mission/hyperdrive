import { type JsonValue, jsonValueSchema } from '../events/json.js'

/** Read this provider's native options from a session's saved map. */
export const harnessOptionsFor = (
  settings: Readonly<Record<string, unknown>>,
  provider: string
): Record<string, JsonValue> => {
  const parsed = jsonValueSchema.safeParse(settings['harnessOptions'])
  if (!parsed.success) return {}
  const map = parsed.data
  if (map === null || typeof map !== 'object' || Array.isArray(map)) return {}
  const entry = map[provider]
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
    return {}
  return entry
}
