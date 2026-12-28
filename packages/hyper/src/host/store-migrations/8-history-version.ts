import type { DatabaseSync } from 'node:sqlite'
import { historyVersionSchema } from './history-version.js'
import type { StoreStep } from './index.js'

/**
 * Step 8 adds the history version counter and the triggers that raise it.
 * It changes no saved content: no row, binding, state or cache is touched.
 */
export const historyVersion: StoreStep = {
  to: 8,
  from: [7],
  name: 'history-version',
  run: (db: DatabaseSync) => db.exec(historyVersionSchema)
}
