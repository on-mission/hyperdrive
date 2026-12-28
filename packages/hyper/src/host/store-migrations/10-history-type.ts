import type { DatabaseSync } from 'node:sqlite'
import { historyTypeSchema } from './history-type.js'
import type { StoreStep } from './index.js'

/**
 * Step 10 adds the empty type index and a marker that nothing is typed yet.
 * It changes no saved content: no row, binding, state or cache is touched.
 * The first typed read fills the index. Open and startup do not.
 */
export const historyType: StoreStep = {
  to: 10,
  from: [9],
  name: 'history-type',
  run: (db: DatabaseSync) => db.exec(historyTypeSchema)
}
