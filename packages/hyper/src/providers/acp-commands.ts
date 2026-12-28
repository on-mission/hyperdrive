import type { CommandEntry, CommandList } from '../events/commands.js'
import type { JsonValue } from '../events/json.js'

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * Rows in ACP's `AvailableCommand` shape as the unified list, with the
 * harness's answer they came in kept as `raw`. `details` adds what a harness
 * says about a row beyond ACP's fields.
 */
export const acpCommandRows = (
  rows: readonly unknown[],
  raw: JsonValue,
  details?: (row: Record<string, unknown>) => Partial<CommandEntry>
): CommandList => {
  return {
    commands: rows.map((value): CommandEntry => {
      const row = object(value) ?? {}
      const name = text(row['name']) ?? ''
      const description = text(row['description'])
      const argumentHint = text(object(row['input'])?.['hint'])
      return {
        name,
        ...(description === undefined ? {} : { description }),
        ...(argumentHint === undefined ? {} : { argumentHint }),
        ...details?.(row),
        // ACP's convention: a prompt that starts with the command's name.
        ...(name.length === 0 ? {} : { invoke: `/${name}` })
      }
    }),
    raw
  }
}

/**
 * The list in an ACP `available_commands_update`, which ACP defines as the
 * harness's full list. `update` is the frame's `params.update`, kept as
 * `raw`. Null when the update carries no list.
 */
export const acpCommandList = (update: JsonValue): CommandList | null => {
  const rows = object(update)?.['availableCommands']
  return Array.isArray(rows) ? acpCommandRows(rows, update) : null
}
