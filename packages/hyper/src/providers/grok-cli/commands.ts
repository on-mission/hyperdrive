import type { CommandEntry, CommandList } from '../../events/commands.js'
import type { JsonValue } from '../../events/json.js'
import { acpCommandRows } from '../acp-commands.js'

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

// Grok's own words for where a skill or command file lives.
const scopes: Record<string, CommandEntry['source']> = {
  local: 'project',
  repo: 'project',
  user: 'user',
  bundled: 'built-in'
}

// What Grok says about a row in its `_meta`. Its own commands carry none.
const details = (row: Record<string, unknown>): Partial<CommandEntry> => {
  const meta = object(row['_meta'])
  if (meta === null) return {}
  const plugin = text(meta['pluginName'])
  const path = text(meta['path']) ?? text(meta['workflowPath'])
  const workflow = text(meta['workflowSource'])
  const source =
    plugin !== undefined
      ? ('plugin' as const)
      : workflow === 'builtin' || workflow === 'bundled'
        ? ('built-in' as const)
        : scopes[text(meta['scope']) ?? '']
  return {
    ...(source === undefined ? {} : { source }),
    ...(plugin === undefined ? {} : { plugin }),
    ...(path === undefined ? {} : { path })
  }
}

/**
 * Grok's answer to `_x.ai/commands/list` (`{ commands, tools }`) as the
 * unified list. Null when the answer carries no list.
 */
export const grokCommandList = (answer: JsonValue): CommandList | null => {
  const rows = object(answer)?.['commands']
  return Array.isArray(rows) ? acpCommandRows(rows, answer, details) : null
}

/** The request that asks Grok for its list: a session's, or a folder's with no session. */
export const grokCommandsMethod = '_x.ai/commands/list'
