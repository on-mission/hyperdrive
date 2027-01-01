import { constants, rmSync, statSync } from 'node:fs'
import { copyFile, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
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
// after. A power loss can still leave the copy before it, or none where a
// folder cannot be synced. A dropped file starts again from what is there, and
// that is checked against the history like any other index.
//
// Opening never does work that grows with the file. A file to drop, to start
// from its copy or to check for damage stays closed to every use until
// prepareDerivedFile is done with it, off the host thread.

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

const exists = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false }) !== undefined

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
/** Files that gave an error of damage, not yet checked. */
const suspect = new Set<string>()
const damaged = new Set<string>()
const preparing = new Map<string, Promise<void>>()
/** The state each file last announced, so a state is reported once, not on every open. */
const announced = new Map<string, string>()

/** A report helps a diagnosis and must never change what happens here. */
const tell = (
  report: ((message: string) => void) | undefined,
  message: string
): void => {
  try {
    report?.(message)
  } catch {
    // A report observer cannot change the index.
  }
}

/**
 * Reports a state of the file the first time it is seen, until the file opens.
 * Without a reporter nothing is recorded, so a later reporter still hears it.
 */
const announce = (
  path: string,
  state: string,
  report: ((message: string) => void) | undefined,
  message: string
): void => {
  if (report === undefined || announced.get(path) === state) return
  announced.set(path, state)
  tell(report, message)
}

/** The derived file cannot be used until it has been prepared. */
export class DerivedFilePending extends UnreadableMessageTail {}

const readMark = (db: DatabaseSync): Mark | undefined => {
  try {
    return db.prepare('SELECT * FROM derived_mark').get() as Mark | undefined
  } catch (error) {
    if (passing.has(sqliteCode(error) ?? -1)) throw error
    return undefined
  }
}

const discard = async (path: string): Promise<void> => {
  // SQLite ignores a journal without its database, so the file goes first.
  await rm(path, { force: true })
  await rm(`${path}-journal`, { force: true })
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
  timeout: number,
  report?: (message: string) => void
): DatabaseSync | undefined => {
  if (!exists(path)) return undefined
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
    tell(
      report,
      "The derived file's mark did not validate for this boot or session; it is built again."
    )
  } catch (error) {
    if (passing.has(sqliteCode(error) ?? -1)) {
      db?.close()
      throw error
    }
    // Not a sign of damage: the file is built again, and the cause is reported.
    tell(
      report,
      `The derived file could not be read; it is built again: ${String(error)}`
    )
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

/** Starts the file from its saved copy, if there is one to use. */
const promote = async (
  directory: string,
  path: string,
  source: string,
  timeout: number,
  report?: (message: string) => void
): Promise<void> => {
  const say = (message: string) => tell(report, message)
  const next = `${path}.tmp`
  await discard(next)
  try {
    await copyFile(
      join(directory, savedCopyName),
      next,
      constants.COPYFILE_FICLONE
    )
    const db = connect(next, timeout)
    try {
      db.exec('PRAGMA journal_mode = MEMORY')
      const mark = readMark(db)
      if (
        mark?.format !== format ||
        mark.boot !== savedCopy ||
        mark.source !== source
      ) {
        say(
          `The saved index copy was not used: ${JSON.stringify(mark ?? null)}`
        )
        return
      }
      db.prepare('UPDATE derived_mark SET boot = ?, file = ?').run(
        bootId(),
        identity(next)
      )
    } finally {
      db.close()
    }
    await rename(next, path)
  } catch (error) {
    // An unreadable copy only means building the index again. Say why.
    say(`The saved index copy could not be used: ${String(error)}`)
  } finally {
    await discard(next)
  }
}

const checkScript = `
  const { parentPort, workerData } = require('node:worker_threads')
  const { DatabaseSync } = require('node:sqlite')
  let whole = false
  try {
    const db = new DatabaseSync(workerData.path, { timeout: workerData.timeout })
    try {
      whole = db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok'
    } finally {
      db.close()
    }
  } catch (error) {
    if (workerData.passing.includes((error.errcode ?? 0) & 0xff)) throw error
  }
  parentPort.postMessage(whole)
`

/** Reads the whole file in a worker. */
const isWhole = (path: string, timeout: number): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(checkScript, {
      eval: true,
      // Hyper prints nothing, and SQLite in a worker warns that it is new.
      stderr: true,
      workerData: { path, timeout, passing: [...passing] }
    })
    worker.once('message', resolve)
    worker.once('error', cause =>
      reject(new DerivedFilePending('The file is in use.', { cause }))
    )
    worker.once('exit', () =>
      reject(new DerivedFilePending('The file was not checked.'))
    )
  })

const prepare = async (
  directory: string,
  path: string,
  timeout: number,
  report?: (message: string) => void
): Promise<void> => {
  if (suspect.has(path)) {
    // The session store was open too, and the damage may be there.
    const whole = await isWhole(path, timeout)
    suspect.delete(path)
    if (whole) {
      // Whole is not enough: the file must also be this boot's. Otherwise it is
      // built again below, and the skip is reported, not silent.
      const source = identity(join(directory, 'session.sqlite'))
      const usable = reopen(path, source, timeout)
      if (usable !== undefined) {
        usable.close()
        return
      }
      tell(
        report,
        'The derived file is whole, but its mark did not validate for this boot or session; it is built again.'
      )
    } else damaged.add(path)
  }
  // Windows cannot remove an open file, and elsewhere its readers would keep
  // the old one. The last of them to close clears the way.
  if ((handles.get(path) ?? 0) > 0)
    throw new DerivedFilePending('The derived file is being replaced.')
  try {
    // The damage may have come from the copy.
    if (damaged.has(path))
      await rm(join(directory, savedCopyName), { force: true })
    await discard(path)
  } catch (cause) {
    throw new UnreadableMessageTail('Could not remove an old derived file.', {
      cause
    })
  }
  damaged.delete(path)
  const source = identity(join(directory, 'session.sqlite'))
  if (exists(join(directory, savedCopyName)))
    await promote(directory, path, source, timeout, report)
  // An unusable copy would keep the file from being made.
  if (!exists(path)) create(path, source, timeout).close()
}

/**
 * Makes the file ready to open, or returns undefined when it is. Fails with
 * DerivedFilePending when that has to wait for a reader of the old file.
 */
export const prepareDerivedFile = (
  directory: string,
  timeout: number,
  report?: (message: string) => void
): Promise<void> | undefined => {
  const path = join(directory, derivedFileName)
  const running = preparing.get(path)
  if (running !== undefined) return running
  const file = openDerivedFile(directory, timeout, report)
  if (file !== undefined) {
    file.close()
    return undefined
  }
  const work = prepare(directory, path, timeout, report).finally(() =>
    preparing.delete(path)
  )
  preparing.set(path, work)
  return work
}

/** Makes a rename last through a power loss, where the system can. */
const syncFolder = async (directory: string): Promise<void> => {
  try {
    const folder = await open(directory, 'r')
    try {
      await folder.sync()
    } finally {
      await folder.close()
    }
  } catch {
    // Windows has no such sync. Without it the copy may be missing after.
  }
}

/** Whether the saved copy is old enough to replace. */
const copyEvery = 1024
/**
 * At most one saved copy per session in this long. A busy session moves past
 * copyEvery every minute or so, and each copy is a backup and two syncs.
 */
export const savedCopyInterval = { ms: 5 * 60_000 }
const lastCopyAt = new Map<string, number>()
/** Notes a saved copy, and forgets ones older than the interval. */
const noteCopy = (path: string) => {
  const now = performance.now()
  for (const [other, at] of lastCopyAt)
    if (now - at >= savedCopyInterval.ms) lastCopyAt.delete(other)
  lastCopyAt.set(path, now)
}

export type DerivedFile = {
  readonly db: DatabaseSync
  /**
   * Saves a copy once the index is new or has moved far enough since the last
   * one. The file must stay open until this settles.
   */
  saveCopy(index: string, through: number): Promise<void> | undefined
  /**
   * What to throw for an error met while this file was open. After an error
   * of damage the file is closed to new uses until it has been checked.
   */
  failure(error: unknown): unknown
  close(): void
}

/**
 * Opens a session's derived file, and makes a first one. Returns undefined for
 * a file that has to be prepared before it can be used.
 */
export const openDerivedFile = (
  directory: string,
  timeout: number,
  report?: (message: string) => void
): DerivedFile | undefined => {
  const path = join(directory, derivedFileName)
  if (preparing.has(path)) {
    announce(
      path,
      'preparing',
      report,
      'The derived file is being prepared; reads wait for it.'
    )
    return undefined
  }
  if (suspect.has(path)) {
    announce(
      path,
      'suspect',
      report,
      'The derived file may be damaged; it is checked before use.'
    )
    return undefined
  }
  if (damaged.has(path)) {
    announce(
      path,
      'damaged',
      report,
      'The derived file is damaged; it is built again.'
    )
    return undefined
  }
  const source = identity(join(directory, 'session.sqlite'))
  let db = reopen(path, source, timeout, report)
  if (db === undefined) {
    if (exists(path) || exists(join(directory, savedCopyName))) return undefined
    // A crash while removing a file can leave its journal.
    rmSync(`${path}-journal`, { force: true })
    db = create(path, source, timeout)
  }
  const opened = db
  announced.delete(path)
  handles.set(path, (handles.get(path) ?? 0) + 1)
  let closed = false
  return {
    db: opened,
    saveCopy(index, through) {
      const mark = readMark(opened)
      if (mark === undefined) return undefined
      if (through - (mark.index_id === index ? mark.copied : 0) <= copyEvery)
        return undefined
      // A new index needs its copy at once; the old one is of no use to it.
      const last = lastCopyAt.get(path)
      if (
        mark.index_id === index &&
        last !== undefined &&
        performance.now() - last < savedCopyInterval.ms
      )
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
          await syncFolder(directory)
          opened
            .prepare('UPDATE derived_mark SET index_id = ?, copied = ?')
            .run(index, through)
          noteCopy(path)
        } finally {
          await clear()
        }
      })()
    },
    failure(error) {
      const code = sqliteCode(error)
      if (code !== corrupt && code !== notDatabase) return error
      suspect.add(path)
      announce(
        path,
        'suspect',
        report,
        'The derived file may be damaged; it is checked before use.'
      )
      return new UnreadableMessageTail(
        `The derived file may be damaged: ${String(error)}`,
        { cause: error }
      )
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
