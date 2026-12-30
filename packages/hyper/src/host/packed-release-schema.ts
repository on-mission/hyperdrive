import { Worker } from 'node:worker_threads'
import { packedReleaseSchema } from './packed-releases.js'
import { messageTailSchema } from './store-migrations/12-message-tail.js'

const schema = `${messageTailSchema}\n${packedReleaseSchema}`.replaceAll(
  'message_tail_',
  'message_tail_packed_v1_'
)

const script = `
const { DatabaseSync } = require('node:sqlite')
const { workerData } = require('node:worker_threads')
const db = new DatabaseSync(workerData.file, { timeout: 0 })
try {
  if (db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete')
    db.exec('PRAGMA journal_mode = PERSIST; PRAGMA journal_size_limit = 1048576')
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(workerData.schema)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
} finally {
  db.close()
}
`

/** Resolve only after SQLite has committed and released its file handle. */
export const initializePackedReleaseSchema = (file: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(script, {
      eval: true,
      workerData: { file, schema }
    })
    let failure: Error | undefined
    worker.on('error', error => {
      failure = error
    })
    worker.on('exit', code => {
      if (code === 0 && failure === undefined) resolve()
      else
        reject(
          failure ?? new Error(`Packed schema worker exited with code ${code}.`)
        )
    })
  })
