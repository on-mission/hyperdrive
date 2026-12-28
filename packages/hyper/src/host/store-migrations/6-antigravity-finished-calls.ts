import type { DatabaseSync } from 'node:sqlite'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import { antigravityProviderId } from '../../providers/antigravity/provider-id.js'
import { toolEvents } from '../../providers/antigravity/tools.js'
import { decodeSavedValue } from '../saved-value.js'
import type { StoreStep } from './index.js'
import { encodeLike, exists } from './values.js'

/**
 * Step 6 repairs a built-in provider's fold bug (fixed in Hyper 828ef28f).
 * agy can report a quick call once, as a `tool_call` frame that is already
 * finished, and the Antigravity fold saved only its tool.started. The saved
 * summary then counted the call open forever, which refused switch and
 * summarize. For each such call this step adds the tool.completed the fixed
 * fold makes, beside its tool.started in the same history row, and takes the
 * call out of the summary's open tools. It goes away at its keep-until date.
 */

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const terminal = new Set(['completed', 'failed', 'cancelled'])

/** The call's own update when its raw frame started it already finished. */
const finishedStart = (raw: unknown, callId: string): JsonValue | undefined => {
  if (!Array.isArray(raw)) return undefined
  for (const item of raw) {
    const frame = isFields(item) ? item['frame'] : undefined
    const params = isFields(frame) ? frame['params'] : undefined
    const update = isFields(params) ? params['update'] : undefined
    if (
      isFields(frame) &&
      frame['method'] === 'session/update' &&
      isFields(update) &&
      update['sessionUpdate'] === 'tool_call' &&
      update['toolCallId'] === callId &&
      terminal.has(String(update['status']))
    )
      return jsonValueSchema.parse(update)
  }
  return undefined
}

const displayOf = (value: unknown): unknown[] | undefined => {
  const batch = isFields(value) ? value['batch'] : undefined
  return isFields(value) &&
    value['type'] === 'batch' &&
    isFields(batch) &&
    Array.isArray(batch['display'])
    ? batch['display']
    : undefined
}

const toolEvent = (item: unknown, type: string): Fields | undefined => {
  const event = isFields(item) ? item['event'] : undefined
  return isFields(event) &&
    event['type'] === type &&
    typeof event['toolCallId'] === 'string'
    ? event
    : undefined
}

/** A display item's source key with its kind replaced. */
const keyOfKind = (key: unknown, kind: string): string | undefined => {
  if (typeof key !== 'string') return undefined
  const parts: unknown = JSON.parse(key)
  if (!Array.isArray(parts) || parts[5] !== 'tool.started') return undefined
  return JSON.stringify(parts.with(5, kind))
}

const run = (db: DatabaseSync): void => {
  /** Adds the missing tool.completed for Antigravity calls started finished. */
  // The turn index and recent messages live in a session's root store but
  // cover its incarnations' rows too, so every store drops its caches. They
  // rebuild from history.
  for (const cache of ['recent_messages', 'reader_cache_v2', 'turn_index_v1'])
    if (exists(db, cache)) db.exec(`DELETE FROM ${cache}`)
  if (!exists(db, 'history') || !exists(db, 'history_raw')) return
  const bindings = new Set(
    db
      .prepare('SELECT id, value FROM bindings')
      .all()
      .flatMap(row => {
        const value = decodeSavedValue(row['value'] as Uint8Array)
        return isFields(value) && value['providerId'] === antigravityProviderId
          ? [row['id'] as string]
          : []
      })
  )
  if (bindings.size === 0) return
  const open = new Map<string, number>()
  for (const row of db
    .prepare('SELECT position, binding, value FROM history ORDER BY position')
    .all()) {
    if (!bindings.has(row['binding'] as string)) continue
    for (const item of displayOf(
      decodeSavedValue(row['value'] as Uint8Array)
    ) ?? []) {
      const started = toolEvent(item, 'tool.started')
      const completed = toolEvent(item, 'tool.completed')
      if (started !== undefined)
        open.set(started['toolCallId'] as string, row['position'] as number)
      if (completed !== undefined)
        open.delete(completed['toolCallId'] as string)
    }
  }
  const readRow = db.prepare('SELECT value FROM history WHERE position = ?')
  const readRaw = db.prepare('SELECT value FROM history_raw WHERE position = ?')
  const writeRow = db.prepare('UPDATE history SET value = ? WHERE position = ?')
  const closed = new Set<string>()
  for (const [callId, position] of open) {
    const raw = readRaw.get(position)?.['value'] as Uint8Array | undefined
    const update =
      raw === undefined
        ? undefined
        : finishedStart(decodeSavedValue(raw), callId)
    if (update === undefined) continue
    const original = readRow.get(position)?.['value'] as Uint8Array
    const value = decodeSavedValue(original)
    const display = displayOf(value)
    const index =
      display?.findIndex(
        item => toolEvent(item, 'tool.started')?.['toolCallId'] === callId
      ) ?? -1
    if (display === undefined || index < 0 || !isFields(value)) continue
    const startedItem = display[index] as Fields
    const started = startedItem['event'] as Fields
    const completed = toolEvents(update, String(started['turnId']))?.find(
      event => event.type === 'tool.completed'
    )
    const key = keyOfKind(startedItem['key'], 'tool.completed')
    if (completed === undefined || key === undefined) continue
    const item = {
      ...startedItem,
      key,
      event: {
        ...completed,
        ...(started['at'] === undefined ? {} : { at: started['at'] })
      }
    }
    const batch = value['batch'] as Fields
    writeRow.run(
      encodeLike(original, {
        ...value,
        batch: { ...batch, display: display.toSpliced(index + 1, 0, item) }
      }),
      position
    )
    closed.add(callId)
  }
  if (closed.size === 0) return
  // The saved summary is rewritten in place: Hyper never rebuilds it.
  const head = db
    .prepare('SELECT rowid AS k, value AS v FROM history_head')
    .get()
  const original = head?.['v'] as Uint8Array | null | undefined
  if (original != null) {
    const summary = decodeSavedValue(original)
    const tools = isFields(summary) ? summary['openTools'] : undefined
    if (isFields(summary) && tools instanceof Set)
      db.prepare('UPDATE history_head SET value = ? WHERE rowid = ?').run(
        encodeLike(original, {
          ...summary,
          openTools: new Set([...tools].filter(id => !closed.has(id)))
        }),
        head?.['k'] as number
      )
  }
}

export const antigravityFinishedCalls: StoreStep = {
  to: 6,
  from: [5],
  name: 'antigravity-finished-calls',
  run
}
