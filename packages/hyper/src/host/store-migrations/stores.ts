import { type Dirent, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { HyperFailure } from '../../failure.js'
import { DurableSessionStore, sessionStoreVersion } from '../session-store.js'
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

// Extended SQLite result code for a hot journal on a read-only handle.
const sqliteReadonlyRollback = 776

const canMigrate = (version: number): boolean =>
  version >= oldestMigratableVersion && version < sessionStoreVersion

/** Keep history-sized migrations and crash recovery off the host loop. */
const runStoreWorker = (
  directory: string,
  operation: 'recover-version' | 'migrate'
): Promise<number> => {
  const source = import.meta.url.endsWith('.ts')
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads')
     void (async () => {
       if (workerData.operation === 'recover-version') {
         const { DatabaseSync } = require('node:sqlite')
         const db = new DatabaseSync(workerData.path)
         try {
           parentPort.postMessage(db.prepare('PRAGMA user_version').get().user_version)
         } finally {
           db.close()
         }
         return
       }
       if (workerData.loader) require(workerData.loader).register()
       const { DurableSessionStore, sessionStoreVersion } = await import(workerData.module)
       DurableSessionStore.open(workerData.directory, { migrate: true }).close()
       parentPort.postMessage(sessionStoreVersion)
     })().catch(error => { throw error })`,
    {
      eval: true,
      workerData: {
        directory,
        operation,
        path: join(directory, 'session.sqlite'),
        module: new URL(
          source ? '../session-store.ts' : '../session-store.js',
          import.meta.url
        ).href,
        loader: source
          ? createRequire(import.meta.url).resolve('tsx/esm/api')
          : undefined
      }
    }
  )
  return new Promise((resolve, reject) => {
    let failure: Error | undefined
    let version: number | undefined
    worker.once('message', value => {
      version = value
    })
    worker.once('error', error => {
      failure = error
    })
    worker.once('exit', code => {
      if (failure !== undefined) reject(failure)
      else if (code === 0 && version !== undefined) resolve(version)
      else
        reject(new Error(`Store preparation worker exited with code ${code}.`))
    })
  })
}

/** Called only by the host's preparation gate, after its cooperative yield. */
export const migrateStoreFile = async (
  directory: string,
  authorize: () => void,
  report: (bytes: number, done: 0 | 1) => void
): Promise<void> => {
  const path = join(directory, 'session.sqlite')
  let version: number
  try {
    version = inspectStore(path, (_db, version) => version)
  } catch (error) {
    // SQLite must write to roll back a hot journal before it can read the
    // version. The lease allows recovery and the worker keeps it off the loop.
    if (
      !(error instanceof Error) ||
      !('errcode' in error) ||
      error.errcode !== sqliteReadonlyRollback
    )
      throw error
    authorize()
    version = await runStoreWorker(directory, 'recover-version')
  }
  if (!canMigrate(version)) return
  authorize()
  const { size } = statSync(path)
  report(size, 0)
  try {
    authorize()
    if (version < 11) await runStoreWorker(directory, 'migrate')
    else DurableSessionStore.open(directory, { migrate: true }).close()
  } finally {
    report(size, 1)
  }
}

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
    message:
      error instanceof HyperFailure && error.kind === 'store-migration-failed'
        ? error.message
        : `This session's saved data could not be opened: ${error instanceof Error ? error.message : String(error)}`
  },
  options: [],
  error:
    error instanceof HyperFailure && error.kind === 'store-migration-failed'
      ? (error.cause ?? error)
      : error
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
