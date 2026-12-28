import type { DatabaseSync } from 'node:sqlite'
import { codexProviderId } from '../../providers/codex/provider-id.js'
import { decodeSavedValue } from '../saved-value.js'
import {
  deferHistoryRepair,
  historyRepairBound,
  markHistoryRepairChanged,
  providerBindings,
  repairRows
} from './deferred-repair.js'
import type { StoreStep } from './index.js'
import { encodeLike, exists } from './values.js'

/**
 * Step 9, a Codex tool page: Codex's page address for an MCP tool call
 * (an MCP App's `ui://` resource) was saved in `tool.completed.resources`;
 * it is now `page`. Each such entry on a Codex MCP call becomes
 * `page: { kind: 'resource', server, tool, uri, display? }`, with the server
 * and the tool taken from the call's saved `tool.started` name
 * (`<server>/<tool>`), and leaves `resources`. A call whose start is not in
 * the store is left as it was. Positions, seqs and turn boundaries stay,
 * and the turn index holds no tool body, so it stays. The reader caches can
 * hold tool results, so they drop, but only in a session that has a page
 * address. Open only records the repair. The first read does the work.
 */

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The events of a history row, wherever the row keeps them. */
const eventsOf = (row: Fields): Fields[] => {
  if (row['type'] === 'change' && isFields(row['change']))
    return [row['change']]
  const batch = row['batch']
  if (
    row['type'] !== 'batch' ||
    !isFields(batch) ||
    !Array.isArray(batch['display'])
  )
    return []
  return batch['display'].flatMap(item =>
    isFields(item) && isFields(item['event']) ? [item['event']] : []
  )
}

/** The completion with its page address moved, or null when it has none. */
const moved = (event: Fields, names: Map<string, string>): Fields | null => {
  if (event['type'] !== 'tool.completed' || isFields(event['page'])) return null
  const name = names.get(String(event['toolCallId']))
  const resources = event['resources']
  if (name === undefined || !Array.isArray(resources)) return null
  const index = resources.findIndex(
    entry =>
      isFields(entry) &&
      typeof entry['uri'] === 'string' &&
      entry['uri'].startsWith('ui://')
  )
  const slash = name.indexOf('/')
  if (index < 0 || slash <= 0 || slash === name.length - 1) return null
  const entry = resources[index] as Fields
  const rest = resources.toSpliced(index, 1)
  const { resources: _resources, ...others } = event
  return {
    ...others,
    ...(rest.length === 0 ? {} : { resources: rest }),
    page: {
      kind: 'resource',
      server: name.slice(0, slash),
      tool: name.slice(slash + 1),
      uri: entry['uri'],
      ...(entry['display'] === 'inline' || entry['display'] === 'fullscreen'
        ? { display: entry['display'] }
        : {})
    }
  }
}

const migrateRow = (row: Fields, names: Map<string, string>): Fields | null => {
  const change = row['change']
  if (row['type'] === 'change' && isFields(change)) {
    const next = moved(change, names)
    return next === null ? null : { ...row, change: next }
  }
  const batch = row['batch']
  if (
    row['type'] !== 'batch' ||
    !isFields(batch) ||
    !Array.isArray(batch['display'])
  )
    return null
  let changed = false
  const display = batch['display'].map(item => {
    if (!isFields(item) || !isFields(item['event'])) return item
    const event = moved(item['event'], names)
    if (event === null) return item
    changed = true
    return { ...item, event }
  })
  return changed ? { ...row, batch: { ...batch, display } } : null
}

const toolKey = (value: unknown): boolean => {
  if (typeof value !== 'string' || !value.startsWith('[')) return true
  try {
    const key: unknown = JSON.parse(value)
    return (
      !Array.isArray(key) ||
      typeof key[5] !== 'string' ||
      key[5] === 'tool.started' ||
      key[5] === 'tool.completed'
    )
  } catch {
    return true
  }
}

export function* repairCodexToolPages(
  db: DatabaseSync
): Generator<void, boolean> {
  const codex = new Set(providerBindings(db, codexProviderId))
  const through = historyRepairBound(db, 'codex-tool-page')
  if (codex.size === 0 || through === 0) return false

  // Keeper display keys carry the saved event kind. The event index locates
  // local changes, whose keys do not carry their kind. These lookups avoid
  // opening ordinary Keeper history rows just to classify them.
  const positions = new Set<number>()
  if (exists(db, 'history_lookup')) {
    const lookup = db.prepare(`
      SELECT id, binding, position, offset FROM history_lookup WHERE kind = ?
      AND (id, binding, position, offset) > (?, ?, ?, ?)
      ORDER BY id, binding, position, offset LIMIT 64
    `)
    for (const kind of ['display-key', 'event']) {
      let after: [string, string, number, number] = ['', '', -1, -2]
      for (;;) {
        const rows = lookup.all(kind, ...after)
        if (rows.length === 0) break
        for (const row of rows) {
          if (
            Number(row['position']) <= through &&
            codex.has(String(row['binding'])) &&
            (kind === 'event' || toolKey(row['id']))
          )
            positions.add(Number(row['position']))
          after = [
            String(row['id']),
            String(row['binding']),
            Number(row['position']),
            Number(row['offset'])
          ]
          yield
        }
      }
    }
  }

  const starts = new Map<string, { name: string; position: number }>()
  const completions = new Set<number>()
  const collect = (position: number, bytes: Uint8Array) => {
    const value = decodeSavedValue(bytes)
    if (!isFields(value)) return
    for (const event of eventsOf(value)) {
      if (
        event['type'] === 'tool.started' &&
        event['kind'] === 'mcp' &&
        typeof event['name'] === 'string' &&
        typeof event['toolCallId'] === 'string'
      ) {
        const id = event['toolCallId']
        if ((starts.get(id)?.position ?? -1) <= position)
          starts.set(id, { name: event['name'], position })
      }
      if (
        event['type'] === 'tool.completed' &&
        !isFields(event['page']) &&
        Array.isArray(event['resources']) &&
        event['resources'].some(
          entry =>
            isFields(entry) &&
            typeof entry['uri'] === 'string' &&
            entry['uri'].startsWith('ui://')
        )
      )
        completions.add(position)
    }
  }
  const read = db.prepare(
    'SELECT binding, value FROM history WHERE position = ?'
  )
  for (const position of positions) {
    const row = read.get(position)
    if (row !== undefined && codex.has(String(row['binding'])))
      collect(position, row['value'] as Uint8Array)
    yield
  }
  // A fork's copied history is written before any live history and does
  // not have display keys. Classify its seed prefix in bounded pages.
  for (const row of repairRows(
    db,
    'SELECT position, source, binding FROM history WHERE position <= ? AND position > ?',
    [through]
  )) {
    if (row['source'] !== 'seed') break
    if (codex.has(String(row['binding']))) {
      const position = Number(row['position'])
      const value = read.get(position)?.['value']
      if (value !== undefined) collect(position, value as Uint8Array)
    }
    yield
  }
  const names = new Map([...starts].map(([id, { name }]) => [id, name]))

  let changed = false
  const update = db.prepare('UPDATE history SET value = ? WHERE position = ?')
  for (const position of completions) {
    const original = read.get(position)?.['value'] as Uint8Array | undefined
    if (original === undefined) continue
    const before = decodeSavedValue(original)
    if (isFields(before)) {
      const after = migrateRow(before, names)
      if (after !== null) {
        if (!changed) markHistoryRepairChanged(db, 'codex-tool-page')
        update.run(encodeLike(original, after), position)
        changed = true
      }
    }
    yield
  }
  return changed
}

const run = (db: DatabaseSync): void => {
  if (
    providerBindings(db, codexProviderId).length === 0 ||
    !exists(db, 'history')
  )
    return
  const tail = db.prepare('SELECT MAX(position) AS position FROM history').get()
  const through = Number(tail?.['position'] ?? 0)
  if (through > 0) deferHistoryRepair(db, 'codex-tool-page', through)
}

export const codexToolPage: StoreStep = {
  to: 9,
  from: [8],
  name: 'codex-tool-page',
  run
}
