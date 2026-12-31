import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bootId } from '../platform/boot-id.js'
import { UnreadableMessageTail } from './message-tail-release.js'
import { messageTailSchema } from './store-migrations/12-message-tail.js'

// A session's derived file holds what can be built again from its history,
// so its writes are never synced: a busy disk cannot hold the host in a sync.
//
// An app crash loses nothing, because the system has every write and the
// journal undoes a half-finished one. A power loss can leave any mix of old
// and new pages, and SQLite does not always notice. So the file names the boot
// that made it and is dropped in any other boot. That row needs no sync
// either: no later boot has the same ID, whatever reached the disk.

export const derivedFileName = 'derived.sqlite'
const format = 1

type Mark = { format: number; boot: string; file: string; source: string }

const identity = (path: string): string => {
  const { dev, ino } = statSync(path, { bigint: true })
  return `${dev}:${ino}`
}

const sqliteCode = (error: unknown): number | undefined => {
  const code = (error as { errcode?: unknown } | null)?.errcode
  // The low byte is the kind of error; the rest says more about it.
  return typeof code === 'number' ? code & 0xff : undefined
}
// Busy, locked, out of memory, disk full and cannot open: the file may be fine.
const passing = new Set([5, 6, 7, 13, 14])
const corrupt = 11
const notDatabase = 26

const handles = new Map<string, number>()
const damaged = new Set<string>()

const readMark = (db: DatabaseSync): Mark | undefined => {
  try {
    return db
      .prepare('SELECT format, boot, file, source FROM derived_mark')
      .get() as Mark | undefined
  } catch (error) {
    if (passing.has(sqliteCode(error) ?? -1)) throw error
    return undefined
  }
}

const discard = (path: string): void => {
  try {
    // SQLite ignores a journal without its database, so the file goes first.
    rmSync(path, { force: true })
    rmSync(`${path}-journal`, { force: true })
  } catch (cause) {
    throw new UnreadableMessageTail('Could not remove an old derived file.', {
      cause
    })
  }
}

const connect = (path: string, timeout: number): DatabaseSync => {
  const db = new DatabaseSync(path, { timeout })
  try {
    db.exec(
      'PRAGMA synchronous = OFF; PRAGMA journal_mode = PERSIST; PRAGMA journal_size_limit = 1048576'
    )
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const reopen = (
  path: string,
  source: string,
  timeout: number
): DatabaseSync | undefined => {
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return undefined
  let db: DatabaseSync | undefined
  try {
    db = connect(path, timeout)
    const mark = readMark(db)
    if (
      mark?.format === format &&
      mark.boot === bootId() &&
      mark.file === identity(path) &&
      mark.source === source
    )
      return db
  } catch (error) {
    if (passing.has(sqliteCode(error) ?? -1)) {
      db?.close()
      throw error
    }
  }
  db?.close()
  return undefined
}

const create = (
  path: string,
  source: string,
  timeout: number
): DatabaseSync => {
  const db = connect(path, timeout)
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec(`
      CREATE TABLE derived_mark (
        format INTEGER NOT NULL, boot TEXT NOT NULL,
        file TEXT NOT NULL, source TEXT NOT NULL
      );
      ${messageTailSchema}
    `)
    db.prepare('INSERT INTO derived_mark VALUES (?, ?, ?, ?)').run(
      format,
      bootId(),
      identity(path),
      source
    )
    db.exec('COMMIT')
    return db
  } catch (error) {
    // Closing undoes the unfinished transaction.
    db.close()
    throw error
  }
}

export type DerivedFile = {
  readonly db: DatabaseSync
  /**
   * What to throw for an error met while this file was open. Damage in this
   * file drops it, so the next use builds it again.
   */
  failure(error: unknown): unknown
  close(): void
}

/** Opens a session's derived file, or makes a new one in place of any it cannot trust. */
export const openDerivedFile = (
  directory: string,
  timeout: number
): DerivedFile => {
  const path = join(directory, derivedFileName)
  const source = identity(join(directory, 'session.sqlite'))
  let db = damaged.has(path) ? undefined : reopen(path, source, timeout)
  if (db === undefined) {
    // Windows cannot remove an open file, and elsewhere its readers would
    // keep the old one. The last of them to close clears the way.
    if ((handles.get(path) ?? 0) > 0)
      throw new UnreadableMessageTail('The derived file is being replaced.')
    discard(path)
    damaged.delete(path)
    db = create(path, source, timeout)
  }
  const opened = db
  handles.set(path, (handles.get(path) ?? 0) + 1)
  let closed = false
  return {
    db: opened,
    failure(error) {
      const code = sqliteCode(error)
      if (code !== corrupt && code !== notDatabase) return error
      try {
        // The session store was open too, and its damage is not ours to hide.
        const result = opened.prepare('PRAGMA quick_check(1)').get()
        if (result?.['quick_check'] === 'ok') return error
      } catch {
        // It cannot even be checked.
      }
      damaged.add(path)
      return new UnreadableMessageTail('The derived file is damaged.', {
        cause: error
      })
    },
    close() {
      if (closed) return
      closed = true
      const left = (handles.get(path) ?? 1) - 1
      if (left > 0) handles.set(path, left)
      else handles.delete(path)
      opened.close()
    }
  }
}
