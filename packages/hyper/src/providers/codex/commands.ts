import type { CommandEntry, CommandList } from '../../events/commands.js'
import type { JsonValue } from '../../events/json.js'

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

// Codex's own words for where a skill lives.
const sources: Record<string, CommandEntry['source']> = {
  repo: 'project',
  user: 'user',
  system: 'built-in',
  admin: 'admin'
}

/**
 * Codex's `skills/list` answer for one folder as the unified list: the
 * skills of its first entry, the folder asked for. Codex lists skills only.
 */
export const codexCommandList = (result: JsonValue): CommandList => {
  const data = object(result)?.['data']
  const rows = Array.isArray(data) ? object(data[0])?.['skills'] : undefined
  const skills = (Array.isArray(rows) ? rows : []).map(row => object(row) ?? {})
  const count = new Map<string, number>()
  for (const skill of skills) {
    const name = text(skill['name'])
    if (name !== undefined) count.set(name, (count.get(name) ?? 0) + 1)
  }
  return {
    commands: skills.map((skill): CommandEntry => {
      const name = text(skill['name']) ?? ''
      const description = text(skill['description'])
      const plugin = text(skill['pluginId'])
      const path = text(skill['path'])
      const source =
        plugin === undefined
          ? sources[text(skill['scope']) ?? '']
          : ('plugin' as const)
      return {
        name,
        ...(description === undefined ? {} : { description }),
        ...(source === undefined ? {} : { source }),
        ...(plugin === undefined ? {} : { plugin }),
        ...(path === undefined ? {} : { path }),
        ...(skill['enabled'] === false ? { disabled: true as const } : {}),
        // Codex runs `$name` anywhere in a message's text, and only when the
        // name is listed once: it does not pick between two of the same name.
        ...(count.get(name) === 1 && skill['enabled'] !== false
          ? { invoke: `$${name}` }
          : {})
      }
    }),
    raw: result
  }
}
