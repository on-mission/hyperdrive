import { type Dirent, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DurableSessionStore, sessionStoreVersion } from '../session-store.js'
import { startupSessionId, timeStartup } from '../startup-phases.js'
import { pendingHistoryRepairs } from './deferred-repair.js'
import { oldestMigratableVersion } from './index.js'

/** Every session store under a data folder: each session's own and each incarnation's. */
export const storePaths = (dataDirectory: string): string[] => {
  const sessions = join(dataDirectory, 'sessions')
  const found: string[] = []
  const walk = (directory: string): void => {
    const rel = relative(sessions, directory)
    const parts = rel === '' ? [] : rel.split(sep)
    const sessionId = parts[0]
    const phase =
      parts.indexOf('incarnations') > 0
        ? 'incarnation-scan'
        : 'store-enumeration'
    let items: Dirent[]
    try {
      items = timeStartup(
        phase,
        sessionId === undefined || sessionId.length === 0
          ? undefined
          : sessionId,
        () => readdirSync(directory, { withFileTypes: true })
      )
    } catch {
      return
    }
    for (const item of items) {
      const path = join(directory, item.name)
      if (item.isDirectory()) walk(path)
      else if (item.name === 'session.sqlite') found.push(path)
    }
  }
  walk(sessions)
  return found.sort()
}

const inspectStore = <T>(
  path: string,
  read: (db: DatabaseSync, version: number) => T
): T => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return read(
      db,
      Number(db.prepare('PRAGMA user_version').get()?.['user_version'])
    )
  } finally {
    db.close()
  }
}

const canMigrate = (version: number): boolean =>
  version >= oldestMigratableVersion && version < sessionStoreVersion

/**
 * The stores this build will bring up to date when it opens the folder, from
 * each store's version number alone: nothing else in it is read.
 */
export const storesToMigrate = (dataDirectory: string): string[] =>
  storePaths(dataDirectory).filter(path => {
    try {
      return inspectStore(path, (_db, version) => canMigrate(version))
    } catch {
      return false
    }
  })

export const storeOpenFailure = (error: unknown) => ({
  failure: {
    code: 'store-migration-failed',
    message: `This session's saved data could not be opened: ${error instanceof Error ? error.message : String(error)}`
  },
  options: [],
  error
})

/**
 * Stores done of the total, and their bytes: one large store takes as long as
 * many small ones, so the bytes are the honest measure of progress.
 */
export type StoreMigrationProgress = {
  done: number
  total: number
  doneBytes: number
  totalBytes: number
}

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/**
 * Brings every older store up to date, one at a time, handing the event loop
 * back between stores so progress reports go out. Call only while holding the
 * host lock and before any agent attaches. A store that fails keeps its old
 * version, untouched, and is listed in `failed`. The initial version check
 * also finds deferred repairs from earlier starts on the same connection.
 */
export const migrateStores = async (
  dataDirectory: string,
  onProgress: ((progress: StoreMigrationProgress) => void) | undefined,
  signal: AbortSignal
): Promise<{
  failed: { path: string; error: unknown }[]
  pendingRepairs: string[]
}> => {
  const pendingRepairs: string[] = []
  const failed: { path: string; error: unknown }[] = []
  const stores: { path: string; bytes: number }[] = []
  const sessionsRoot = join(dataDirectory, 'sessions')
  for (const [index, path] of storePaths(dataDirectory).entries()) {
    const sessionId = startupSessionId(sessionsRoot, path)
    signal.throwIfAborted()
    try {
      const version = timeStartup('store-open', sessionId, () =>
        inspectStore(path, (db, version) => {
          if (version === sessionStoreVersion) {
            try {
              if (pendingHistoryRepairs(db).length > 0)
                pendingRepairs.push(dirname(path))
            } catch (error) {
              failed.push({ path, error })
            }
          }
          return version
        })
      )
      if (canMigrate(version)) stores.push({ path, bytes: sizeOf(path) })
    } catch {}
    if ((index + 1) % 32 === 0)
      await new Promise<void>(resolve => setImmediate(resolve))
  }
  const totalBytes = stores.reduce((sum, store) => sum + store.bytes, 0)
  let doneBytes = 0
  const report = (done: number): void => {
    try {
      onProgress?.({ done, total: stores.length, doneBytes, totalBytes })
    } catch {}
  }
  if (stores.length === 0) return { failed, pendingRepairs }
  report(0)
  for (const [index, { path, bytes }] of stores.entries()) {
    signal.throwIfAborted()
    try {
      const directory = dirname(path)
      const store = DurableSessionStore.open(directory, { migrate: true })
      try {
        if (store.pendingHistoryRepairs().length > 0)
          pendingRepairs.push(directory)
      } finally {
        store.close()
      }
    } catch (error) {
      failed.push({ path, error })
    }
    doneBytes += bytes
    report(index + 1)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  return { failed, pendingRepairs }
}
