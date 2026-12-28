import { DatabaseSync } from 'node:sqlite'
import { currentAsk } from '../../events/question-answers.js'
import { decodeSavedValue } from '../saved-value.js'
import type { StoreSession, StoreStep } from './index.js'
import { encodeLike, exists } from './values.js'

/**
 * Step 7, questions as one ask: a saved `question` `{ text, options? }`
 * becomes `questions: [{ id: '1', text, options: [{ label }], multiSelect:
 * false, allowsText: true }]` with `request: null`, and a saved
 * `question.answered` `{ text }` gains `answers: { '1': { text } }` (a
 * declined one `answers: {}`). Positions, seqs and turn boundaries stay,
 * and the turn index holds no question content, so it stays. The reader cache
 * and recent messages can hold question entries (the reader cache's anchor,
 * the approval order's held entries), so they drop, but only in a session
 * that has questions.
 */

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const migrateEvent = (event: Fields): Fields | null => {
  if (event['type'] === 'question' && !Object.hasOwn(event, 'questions'))
    return currentAsk(event)
  if (event['type'] === 'question.answered' && !Object.hasOwn(event, 'answers'))
    return {
      ...event,
      answers:
        event['outcome'] === 'declined'
          ? {}
          : {
              '1': {
                text: typeof event['text'] === 'string' ? event['text'] : ''
              }
            }
    }
  return null
}

const migrateHistory = (row: Fields): Fields | null => {
  const change = row['change']
  if (row['type'] === 'change' && isFields(change)) {
    const next = migrateEvent(change)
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
    const event = migrateEvent(item['event'])
    if (event === null) return item
    changed = true
    return { ...item, event }
  })
  return changed ? { ...row, batch: { ...batch, display } } : null
}

/**
 * Whether a store indexes a question. Saving a history row indexes every
 * question event with a non-empty questionId; one without could not be read
 * as a question before this step or after it.
 */
const indexesQuestion = (db: DatabaseSync): boolean =>
  exists(db, 'history_lookup') &&
  db
    .prepare("SELECT 1 FROM history_lookup WHERE kind = 'question' LIMIT 1")
    .get() !== undefined

/** An unreadable store counts as having questions: the caches then rebuild. */
const storeIndexesQuestion = (path: string): boolean => {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    return indexesQuestion(db)
  } catch {
    return true
  } finally {
    db?.close()
  }
}

/**
 * Every saved value that holds a question event contains the bytes of
 * "question": a portable value is JSON text, and V8 writes the event's type
 * string as one-byte text, or as UTF-16 when it was held two-byte. SQLite
 * finds them without a row being read into JavaScript.
 */
const marks = [
  Buffer.from('question', 'latin1'),
  Buffer.from('question', 'utf16le')
]

const run = (db: DatabaseSync, session: StoreSession): void => {
  // Every readable saved question is in history_lookup: a session none of
  // whose stores has one has no question to rewrite, and its stores are not
  // read; an answer whose question is in none of them is left as it is. In a
  // session that has one, every store is searched, since an answer can be
  // saved in another store than its question.
  if (!indexesQuestion(db) && !session.otherStores.some(storeIndexesQuestion))
    return
  if (exists(db, 'history')) {
    const positions = db
      .prepare(
        'SELECT position FROM history WHERE instr(value, ?) > 0 OR instr(value, ?) > 0'
      )
      .all(...marks)
      .map(row => row['position'] as number)
    const read = db.prepare('SELECT value FROM history WHERE position = ?')
    const update = db.prepare('UPDATE history SET value = ? WHERE position = ?')
    for (const position of positions) {
      const original = read.get(position)?.['value'] as Uint8Array
      const before = decodeSavedValue(original)
      if (!isFields(before)) continue
      const after = migrateHistory(before)
      if (after !== null) update.run(encodeLike(original, after), position)
    }
  }
  // A session's reader cache and recent messages cover the rows of its root
  // store and every incarnation, so each store of a session with questions
  // drops its own.
  for (const cache of ['recent_messages', 'reader_cache_v2'])
    if (exists(db, cache)) db.exec(`DELETE FROM ${cache}`)
}

export const questionShape: StoreStep = {
  to: 7,
  from: [6],
  name: 'question-shape',
  run
}
