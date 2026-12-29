import { type Dirent, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sessionStoreVersion } from '../session-store.js'
import { oldestMigratableVersion } from './index.js'

/** Every session store under a data folder: each session's own and each incarnation's. */
export const storePaths = (dataDirectory: string): string[] => {
  const sessions = join(dataDirectory, 'sessions')
  const found: string[] = []
  const walk = (directory: string): void => {
    let items: Dirent[]
    try {
      items = readdirSync(directory, { withFileTypes: true })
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
 * The stores this build can bring up to date when it first opens them, from
 * each store's version number alone.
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
 * Progress for the file being migrated. A lazily opened file reports zero
 * and one against a total of one. Byte counts describe that file.
 */
export type StoreMigrationProgress = {
  done: number
  total: number
  doneBytes: number
  totalBytes: number
}
