import { constants, copyFileSync, rmSync, statSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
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
//
// Building everything again is slow for a long session, so a saved copy lies
// beside the file. It is synced before it gets its name and never changed
// after, so it is whole or absent. A dropped file starts again from it, and
// what it holds is checked against the history like any other index.

export const derivedFileName = 'derived.sqlite'
export const savedCopyName = 'derived.saved.sqlite'
const savedCopy = 'saved copy'
const format = 1

type Mark = {
  format: number
  boot: string
  file: string
  source: string
  /** The index in the saved copy, and how far it reached. */
  index_id: string
  copied: number
}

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
    return db.prepare('SELECT * FROM derived_mark').get() as Mark | undefined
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
        file TEXT NOT NULL, source TEXT NOT NULL,
        index_id TEXT NOT NULL, copied INTEGER NOT NULL
      );
      ${messageTailSchema}
    `)
    db.prepare('INSERT INTO derived_mark VALUES (?, ?, ?, ?, ?, 0)').run(
      format,
      bootId(),
      identity(path),
      source,
      ''
    )
    db.exec('COMMIT')
    return db
  } catch (error) {
    // Closing undoes the unfinished transaction.
    db.close()
    throw error
  }
}

/** Starts the file from its saved copy, or says that there is none to use. */
const promote = (
  directory: string,
  path: string,
  source: string,
  timeout: number
): DatabaseSync | undefined => {
  const saved = join(directory, savedCopyName)
  let db: DatabaseSync | undefined
  try {
    if (statSync(saved, { throwIfNoEntry: false }) === undefined)
      return undefined
    copyFileSync(saved, path, constants.COPYFILE_FICLONE)
    db = connect(path, timeout)
    const mark = readMark(db)
    if (
      mark?.format === format &&
      mark.boot === savedCopy &&
      mark.source === source
    ) {
      // Until this lands the file names no boot, and a crash drops it again.
      db.prepare('UPDATE derived_mark SET boot = ?, file = ?').run(
        bootId(),
        identity(path)
      )
      return db
    }
  } catch {
    // An unreadable copy only means building the index again.
  }
  db?.close()
  discard(path)
  return undefined
}

/** Whether the saved copy is old enough to replace. */
const copyEvery = 1024

export type DerivedFile = {
  readonly db: DatabaseSync
  /**
   * Saves a copy once the index is new or has moved far enough since the last
   * one. The file must stay open until this settles.
   */
  saveCopy(index: string, through: number): Promise<void> | undefined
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
    // The damage may have come from the copy.
    if (damaged.has(path)) discard(join(directory, savedCopyName))
    discard(path)
    damaged.delete(path)
    db =
      promote(directory, path, source, timeout) ?? create(path, source, timeout)
  }
  const opened = db
  handles.set(path, (handles.get(path) ?? 0) + 1)
  let closed = false
  return {
    db: opened,
    saveCopy(index, through) {
      const mark = readMark(opened)
      if (mark === undefined) return undefined
      if (through - (mark.index_id === index ? mark.copied : 0) <= copyEvery)
        return undefined
      return (async () => {
        const saved = join(directory, savedCopyName)
        const temporary = `${saved}.tmp`
        const clear = () =>
          Promise.all(
            [temporary, `${temporary}-journal`].map(name =>
              rm(name, { force: true })
            )
          )
        await clear()
        try {
          await backup(opened, temporary)
          const copy = connect(temporary, timeout)
          try {
            // The copy is whole before this, and synced as a whole after it.
            copy.exec('PRAGMA journal_mode = MEMORY')
            copy
              .prepare(
                "UPDATE derived_mark SET boot = ?, file = '', index_id = ?, copied = ?"
              )
              .run(savedCopy, index, through)
          } finally {
            copy.close()
          }
          const file = await open(temporary, 'r+')
          try {
            await file.sync()
          } finally {
            await file.close()
          }
          await rename(temporary, saved)
          opened
            .prepare('UPDATE derived_mark SET index_id = ?, copied = ?')
            .run(index, through)
        } finally {
          await clear()
        }
      })()
    },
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
