import type { DatabaseSync } from 'node:sqlite'
import { decodeSavedValue } from '../saved-value.js'
import type { StoreStep } from './index.js'
import { encodeLike, exists } from './values.js'

/**
 * Step 5, the send redesign (Hyper 553e5097): a message's `from`/`preface`
 * become its joined text and `metadata`, send intents and queued ledger
 * commands say whether they queue, and the saved summary's queue gets the
 * new payload shape and Stop counters. The reader caches rebuild.
 */

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = (part: unknown): part is string =>
  typeof part === 'string' && part !== ''
const joinText = (preface: unknown, text: unknown): string =>
  [preface, text].filter(nonEmpty).join('\n\n')

/** The sender as the metadata now carries it; the person, or none, is no sender. */
const mappedFrom = (from: unknown): Fields | undefined => {
  if (!isFields(from) || from['kind'] === 'person') return undefined
  if (from['kind'] === 'agent')
    return {
      kind: 'agent',
      id: from['id'],
      ...(from['name'] === undefined ? {} : { name: from['name'] })
    }
  if (from['kind'] === 'system') return { kind: 'system' }
  throw new Error(`Unknown sender kind ${JSON.stringify(from)}`)
}
const hasOld = (value: unknown): boolean =>
  isFields(value) &&
  (Object.hasOwn(value, 'from') || Object.hasOwn(value, 'preface'))

/** A message's text and metadata in the new shape, from its old `from`/`preface`. */
const moved = (
  text: unknown,
  from: unknown,
  preface: unknown,
  metadata: unknown
) => {
  const sender = mappedFrom(from)
  const body = typeof text === 'string' ? text : ''
  const all: Fields = {
    ...(isFields(metadata) ? metadata : {}),
    ...(sender === undefined ? {} : { from: sender }),
    ...(nonEmpty(preface) ? { preface } : {}),
    ...(nonEmpty(preface) && body === '' ? { continued: true } : {})
  }
  return {
    sender,
    fields: {
      text: joinText(preface, body),
      ...(Object.keys(all).length === 0 ? {} : { metadata: all })
    }
  }
}

const migrateMessage = (entry: Fields): Fields | null => {
  if (!hasOld(entry)) return null
  const { from, preface, ...rest } = entry
  return {
    ...rest,
    ...moved(rest['text'], from, preface, rest['metadata']).fields
  }
}

/** A send intent: one that named a sender queues; the person's acted at once. */
const migrateIntent = (entry: Fields): Fields | null => {
  if (!hasOld(entry) && entry['queue'] !== undefined) return null
  const { from, preface, ...rest } = entry
  const { sender, fields } = moved(
    rest['text'],
    from,
    preface,
    rest['metadata']
  )
  return {
    ...rest,
    ...fields,
    ...(rest['queue'] === undefined ? { queue: sender !== undefined } : {})
  }
}

/** A command holder (a ledger entry, a host send input): preface joined, `from` becomes `queued`. */
const migrateCommandHolder = (value: Fields): Fields | null => {
  const command = value['command']
  if (!isFields(command) || typeof command['type'] !== 'string') return null
  if (!hasOld(value) && !Object.hasOwn(command, 'preface')) return null
  const { from, ...holder } = value
  const sender = mappedFrom(from)
  let next = command
  if (command['type'] === 'prompt' || command['type'] === 'steer') {
    const { preface, ...rest } = command
    next = {
      ...rest,
      ...moved(rest['text'], from, preface, rest['metadata']).fields
    }
  }
  return {
    ...holder,
    command: next,
    ...(sender === undefined ? {} : { queued: true })
  }
}

const migrateDeferredRow = (row: Fields): Fields | null => {
  const input = row['input']
  if (!isFields(input)) return null
  const next = migrateCommandHolder(input)
  return next === null ? null : { ...row, input: next }
}

const migrateNode = (node: Fields): Fields | null => {
  if (node['type'] === 'message.user' || node['type'] === 'message.queued')
    return migrateMessage(node)
  if (
    node['type'] === 'command' &&
    node['command'] === 'send' &&
    node['state'] === 'intent'
  )
    return migrateIntent(node)
  return migrateCommandHolder(node)
}

const migrateHistory = (row: Fields): Fields | null => {
  const change = row['change']
  if (row['type'] === 'change' && isFields(change)) {
    const next = migrateNode(change)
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
    const event = migrateNode(item['event'])
    if (event === null) return item
    changed = true
    return { ...item, event }
  })
  return changed ? { ...row, batch: { ...batch, display } } : null
}

/** Each saved value column: rewritten in place, under its own key. */
const columns = [
  ['history', 'position', 'value', migrateHistory],
  ['commands', 'key', 'value', migrateCommandHolder],
  ['deferred_commands', 'id', 'value', migrateDeferredRow]
] as const

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * The saved summary's queue with the Stop counters the new routing reads.
 * Only their relation matters: a retried queued send may release a hold when
 * its intentStops equals stopCount (no Stop came after its intent), and a
 * stopped queue means one did. The stored key personSends stays as it is.
 */
const filledQueue = (queue: Fields): Fields | null => {
  const intents = queue['intentStops']
  const keptIntents = isFields(intents) && Object.values(intents).every(finite)
  if (
    finite(queue['stopCount']) &&
    finite(queue['releaseCount']) &&
    keptIntents
  )
    return null
  const stopCount = finite(queue['stopCount']) ? queue['stopCount'] : 0
  const releaseCount = finite(queue['releaseCount']) ? queue['releaseCount'] : 0
  const queued = Array.isArray(queue['queued']) ? queue['queued'] : []
  const intentStops = keptIntents
    ? intents
    : queue['stopped'] === true
      ? {}
      : Object.fromEntries(
          queued.flatMap(message =>
            isFields(message) && typeof message['messageId'] === 'string'
              ? [[message['messageId'], stopCount]]
              : []
          )
        )
  return { ...queue, stopCount, releaseCount, intentStops }
}

const run = (db: DatabaseSync): void => {
  for (const [table, key, column, migrate] of columns) {
    if (!exists(db, table)) continue
    const update = db.prepare(
      `UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`
    )
    for (const row of db
      .prepare(`SELECT ${key} AS k, ${column} AS v FROM ${table}`)
      .all()) {
      const original = row['v'] as Uint8Array
      const before = decodeSavedValue(original)
      if (!isFields(before)) continue
      const after = migrate(before)
      if (after !== null)
        update.run(encodeLike(original, after), row['k'] as number | string)
    }
  }
  // The saved summary is rewritten in place: Hyper never rebuilds it.
  if (exists(db, 'history_head')) {
    const head = db
      .prepare('SELECT rowid AS k, value AS v FROM history_head')
      .get()
    const original = head?.['v'] as Uint8Array | null | undefined
    if (original != null) {
      const summary = decodeSavedValue(original)
      const observed = isFields(summary) ? summary['observedQueue'] : undefined
      const queue = isFields(observed) ? observed['queue'] : undefined
      if (isFields(summary) && isFields(observed) && isFields(queue)) {
        const filled = filledQueue(queue)
        const queued = queue['queued']
        let updated = false
        const messages = Array.isArray(queued)
          ? queued.map(message => {
              const next = isFields(message) ? migrateMessage(message) : null
              if (next !== null) updated = true
              return next ?? message
            })
          : queued
        if (filled !== null || updated)
          db.prepare('UPDATE history_head SET value = ? WHERE rowid = ?').run(
            encodeLike(original, {
              ...summary,
              observedQueue: {
                ...observed,
                queue: {
                  ...(filled ?? queue),
                  ...(updated ? { queued: messages } : {})
                }
              }
            }),
            head?.['k'] as number
          )
      }
    }
  }
  // Rebuildable from history.
  for (const cache of ['recent_messages', 'reader_cache_v2'])
    if (exists(db, cache)) db.exec(`DELETE FROM ${cache}`)
}

export const sendShape: StoreStep = {
  to: 5,
  from: [3, 4],
  name: 'send-shape',
  run
}
