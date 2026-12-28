import type { CommandEntry, CommandList } from '../../events/commands.js'
import type { JsonValue } from '../../events/json.js'

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

// The `source` words Claude Code gives that mean the same as Hyper's.
const sources: Record<string, CommandEntry['source']> = {
  project: 'project',
  user: 'user'
}

/**
 * The rows of the SDK's `supportedCommands()` as the unified list. Claude
 * Code lists commands and skills together and runs each from a message that
 * starts with `/name`.
 */
export const claudeCommandList = (rows: JsonValue): CommandList => ({
  commands: (Array.isArray(rows) ? rows : []).map((value): CommandEntry => {
    const row = object(value) ?? {}
    const name = text(row['name']) ?? ''
    const description = text(row['description'])
    const argumentHint = text(row['argumentHint'])
    const source =
      row['builtin'] === true
        ? ('built-in' as const)
        : sources[text(row['source']) ?? '']
    return {
      name,
      ...(description === undefined ? {} : { description }),
      ...(argumentHint === undefined ? {} : { argumentHint }),
      ...(source === undefined ? {} : { source }),
      ...(name.length === 0 ? {} : { invoke: `/${name}` })
    }
  }),
  raw: rows
})
